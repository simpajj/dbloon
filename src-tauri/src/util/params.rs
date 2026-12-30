//! User-supplied SQL parameter binding.
//!
//! The scanner in `util::sql` detects `:name` and `$1` placeholders outside
//! strings, quoted identifiers, comments, and PostgreSQL dollar-quoted bodies.
//! This module resolves the supplied `QueryParam` bindings, validates their
//! lossless `CellValue`s, and rewrites placeholders into driver-native bound
//! parameter syntax (`$1` for PostgreSQL, `?1` for SQLite). User values are
//! never interpolated into SQL text.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use crate::error::AppError;
use crate::models::{CellValue, QueryParam};
use crate::util::encoding::base64_decode;
use crate::util::sql::{placeholder_occurrences, Placeholder};

/// Driver-native placeholder syntax used after rewriting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaceholderStyle {
    /// PostgreSQL extended protocol: `$1`, `$2`, ...
    Postgres,
    /// SQLite numbered parameters: `?1`, `?2`, ...
    Sqlite,
}

/// SQL rewritten for the target driver plus the ordered bound values.
#[derive(Debug, Clone, PartialEq)]
pub struct BoundQuery {
    pub sql: String,
    /// Values ordered to match slot 1, 2, ... in the rewritten SQL.
    pub values: Vec<CellValue>,
}

/// Validates placeholders and bindings without producing driver-specific SQL.
pub fn validate_query_parameters(
    sql: &str,
    params: Option<&[QueryParam]>,
) -> Result<(), AppError> {
    prepare_query(sql, params, PlaceholderStyle::Postgres).map(|_| ())
}

/// Resolves `params` against `sql` and rewrites placeholders for `style`.
///
/// When `params` is `None` the SQL is returned untouched with no bound values,
/// so existing parameter-free requests remain byte-for-byte identical.
pub fn prepare_query(
    sql: &str,
    params: Option<&[QueryParam]>,
    style: PlaceholderStyle,
) -> Result<BoundQuery, AppError> {
    let Some(params) = params else {
        return Ok(BoundQuery {
            sql: sql.to_owned(),
            values: Vec::new(),
        });
    };

    let mut provided: HashMap<&str, &CellValue> = HashMap::with_capacity(params.len());
    for param in params {
        if param.name.trim().is_empty() {
            return Err(AppError::invalid_request(
                "Parameter names must not be empty.",
            ));
        }
        if provided
            .insert(param.name.as_str(), &param.value)
            .is_some()
        {
            return Err(AppError::invalid_request(format!(
                "Parameter '{}' was supplied more than once.",
                param.name
            )));
        }
    }

    let occurrences = placeholder_occurrences(sql);
    let mut unique: Vec<Placeholder> = Vec::new();
    let mut seen: HashSet<Placeholder> = HashSet::new();
    for occurrence in &occurrences {
        if seen.insert(occurrence.placeholder.clone()) {
            unique.push(occurrence.placeholder.clone());
        }
    }

    if unique.is_empty() {
        if let Some(extra) = provided.keys().next() {
            return Err(AppError::invalid_request(format!(
                "Unknown parameter '{extra}' (SQL contains no placeholders)."
            )));
        }
        return Ok(BoundQuery {
            sql: sql.to_owned(),
            values: Vec::new(),
        });
    }

    let mut slots: HashMap<Placeholder, usize> = HashMap::with_capacity(unique.len());
    let mut values: Vec<CellValue> = Vec::with_capacity(unique.len());
    let mut used_names: HashSet<String> = HashSet::with_capacity(unique.len());
    for (index, placeholder) in unique.iter().enumerate() {
        let name = placeholder.key();
        let Some(value) = provided.get(name.as_str()).copied() else {
            return Err(AppError::invalid_request(format!(
                "Missing value for parameter {name}."
            )));
        };
        validate_bound_value(&name, value)?;
        slots.insert(placeholder.clone(), index + 1);
        values.push(value.clone());
        used_names.insert(name);
    }

    for name in provided.keys() {
        if !used_names.contains(*name) {
            return Err(AppError::invalid_request(format!(
                "Unknown parameter '{name}'."
            )));
        }
    }

    if occurrences.is_empty() {
        return Ok(BoundQuery {
            sql: sql.to_owned(),
            values,
        });
    }

    let mut rewritten = String::with_capacity(sql.len() + unique.len() * 3);
    let mut cursor = 0usize;
    for occurrence in &occurrences {
        rewritten.push_str(&sql[cursor..occurrence.start]);
        let slot = slots
            .get(&occurrence.placeholder)
            .copied()
            .expect("unique placeholder has an assigned slot");
        match style {
            PlaceholderStyle::Postgres => {
                write!(&mut rewritten, "${slot}").expect("writing to String cannot fail");
            }
            PlaceholderStyle::Sqlite => {
                write!(&mut rewritten, "?{slot}").expect("writing to String cannot fail");
            }
        }
        cursor = occurrence.end;
    }
    rewritten.push_str(&sql[cursor..]);

    Ok(BoundQuery {
        sql: rewritten,
        values,
    })
}

fn validate_bound_value(name: &str, value: &CellValue) -> Result<(), AppError> {
    match value {
        CellValue::Null | CellValue::Bool(_) | CellValue::Text(_) | CellValue::Json(_) => Ok(()),
        CellValue::I64(text) => text.parse::<i64>().map(|_| ()).map_err(|_| {
            AppError::invalid_request(format!(
                "Parameter '{name}' is not a signed 64-bit integer: '{text}'."
            ))
        }),
        CellValue::F64(number) => {
            if number.is_finite() {
                Ok(())
            } else {
                Err(AppError::invalid_request(format!(
                    "Parameter '{name}' must be a finite floating-point number."
                )))
            }
        }
        CellValue::Bytes(encoded) => base64_decode(encoded).map(|_| ()).map_err(|error| {
            AppError::invalid_request(format!(
                "Parameter '{name}' has invalid base64 bytes: {error}"
            ))
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::sql::find_placeholders;

    fn param(name: &str, value: CellValue) -> QueryParam {
        QueryParam {
            name: name.to_owned(),
            value,
        }
    }

    #[test]
    fn rewrites_named_and_positional_placeholders_for_postgres() {
        let params = vec![
            param(":tenant", CellValue::I64("42".to_owned())),
            param("$2", CellValue::Text("it's".to_owned())),
            param("$1", CellValue::Null),
        ];
        let bound = prepare_query(
            "SELECT :tenant, $2, $1, :tenant, $2 -- :tenant",
            Some(&params),
            PlaceholderStyle::Postgres,
        )
        .expect("bind");
        assert_eq!(
            bound.sql,
            "SELECT $1, $2, $3, $1, $2 -- :tenant"
        );
        assert_eq!(
            bound.values,
            vec![
                CellValue::I64("42".to_owned()),
                CellValue::Text("it's".to_owned()),
                CellValue::Null,
            ]
        );
    }

    #[test]
    fn rewrites_for_sqlite_and_ignores_strings_comments_casts_and_dollar_bodies() {
        let params = vec![
            param(":id", CellValue::I64("9223372036854775807".to_owned())),
            param(":name", CellValue::Text("O'Brien".to_owned())),
        ];
        let sql = "SELECT id::text, now()::date, '12:30:00', $$ :not_a_param $$, \
                   /* :id */ -- :name\nWHERE id = :id AND name = :name AND note = ':id'";
        assert_eq!(
            find_placeholders(sql)
                .iter()
                .map(Placeholder::key)
                .collect::<Vec<_>>(),
            vec![":id", ":name"]
        );
        let bound = prepare_query(sql, Some(&params), PlaceholderStyle::Sqlite).expect("bind");
        assert!(bound.sql.contains("WHERE id = ?1 AND name = ?2"));
        assert!(bound.sql.contains("'12:30:00'"));
        assert!(bound.sql.contains("$$ :not_a_param $$"));
        assert!(bound.sql.contains("/* :id */ -- :name"));
        assert!(bound.sql.contains("note = ':id'"));
        assert_eq!(bound.values, vec![params[0].value.clone(), params[1].value.clone()]);
    }

    #[test]
    fn scanner_handles_casts_assignments_positional_values_and_identifiers() {
        assert_eq!(
            find_placeholders(
                "SELECT col::text, now()::date, '12:30:00', \"colon:name\", foo$1, \
                 $$ :inside $$, -- :line\n x := :assigned, arr[:index]"
            ),
            vec![
                Placeholder::Named("assigned".to_owned()),
                Placeholder::Named("index".to_owned()),
            ]
        );
        assert_eq!(
            find_placeholders("SELECT $1, $2, $1, $10::int, $0, $999"),
            vec![
                Placeholder::Positional(1),
                Placeholder::Positional(2),
                Placeholder::Positional(10),
                Placeholder::Positional(999),
            ]
        );
    }

    #[test]
    fn no_params_leaves_sql_untouched() {
        let sql = "SELECT :ignored, $1";
        let bound = prepare_query(sql, None, PlaceholderStyle::Postgres).expect("untouched");
        assert_eq!(bound.sql, sql);
        assert!(bound.values.is_empty());
    }

    #[test]
    fn rejects_missing_extra_duplicate_and_invalid_parameters() {
        let missing = prepare_query(
            "SELECT :id",
            Some(&[]),
            PlaceholderStyle::Postgres,
        )
        .expect_err("missing");
        assert!(missing.message.contains("Missing value for parameter :id"));

        let extra = prepare_query(
            "SELECT 1",
            Some(&[param(":id", CellValue::Null)]),
            PlaceholderStyle::Postgres,
        )
        .expect_err("extra");
        assert!(extra.message.contains("Unknown parameter ':id'"));

        let duplicate = prepare_query(
            "SELECT :id",
            Some(&[
                param(":id", CellValue::Null),
                param(":id", CellValue::Null),
            ]),
            PlaceholderStyle::Postgres,
        )
        .expect_err("duplicate");
        assert!(duplicate.message.contains("supplied more than once"));

        let invalid_i64 = prepare_query(
            "SELECT :id",
            Some(&[param(":id", CellValue::I64("not-an-int".to_owned()))]),
            PlaceholderStyle::Postgres,
        )
        .expect_err("invalid i64");
        assert!(invalid_i64.message.contains("64-bit integer"));
    }
}

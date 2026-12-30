//! Driver-agnostic validation and SQL generation for atomic batch writes.

use std::collections::HashSet;

use crate::error::AppError;
use crate::models::{BatchUpdateRequest, CellValue, InsertValue, UpdateAssignment};
use crate::util::encoding::base64_decode;

/// Placeholder syntax for generated statements.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaceholderStyle {
    /// PostgreSQL: `$1`, `$2`, ...
    Postgres,
    /// SQLite: `?1`, `?2`, ...
    Sqlite,
}

impl PlaceholderStyle {
    fn placeholder(self, index: usize) -> String {
        match self {
            Self::Postgres => format!("${index}"),
            Self::Sqlite => format!("?{index}"),
        }
    }
}

fn validate_assignments(
    row_label: &str,
    assignments: &[UpdateAssignment],
    require_non_empty: bool,
) -> Result<(), AppError> {
    if require_non_empty && assignments.is_empty() {
        return Err(AppError::invalid_request(format!(
            "{row_label} has no column assignments."
        )));
    }
    let mut columns_seen = HashSet::new();
    for assignment in assignments {
        if assignment.column.trim().is_empty() {
            return Err(AppError::invalid_request(format!(
                "{row_label} contains an assignment with an empty column name."
            )));
        }
        if !columns_seen.insert(assignment.column.as_str()) {
            return Err(AppError::invalid_request(format!(
                "{row_label} assigns column '{}' more than once.",
                assignment.column
            )));
        }
        validate_cell_value(&assignment.value).map_err(|message| {
            AppError::invalid_request(format!(
                "{row_label}, column '{}': {message}",
                assignment.column
            ))
        })?;
    }
    Ok(())
}

fn validate_insert_values(row_label: &str, values: &[InsertValue]) -> Result<(), AppError> {
    let mut columns_seen = HashSet::new();
    for entry in values {
        if entry.column.trim().is_empty() {
            return Err(AppError::invalid_request(format!(
                "{row_label} contains an insert value with an empty column name."
            )));
        }
        if !columns_seen.insert(entry.column.as_str()) {
            return Err(AppError::invalid_request(format!(
                "{row_label} inserts column '{}' more than once.",
                entry.column
            )));
        }
        validate_cell_value(&entry.value).map_err(|message| {
            AppError::invalid_request(format!(
                "{row_label}, column '{}': {message}",
                entry.column
            ))
        })?;
    }
    Ok(())
}

fn validate_pk_values(
    row_label: &str,
    pk_values: &[CellValue],
    pk_columns_len: usize,
) -> Result<(), AppError> {
    if pk_values.len() != pk_columns_len {
        return Err(AppError::invalid_request(format!(
            "{row_label} has {} primary key value(s) but {pk_columns_len} primary key column(s).",
            pk_values.len()
        )));
    }
    for value in pk_values {
        validate_cell_value(value)
            .map_err(|message| AppError::invalid_request(format!("{row_label}: {message}")))?;
    }
    Ok(())
}

/// Validates a batch-write request before any database work begins.
pub fn validate_request(request: &BatchUpdateRequest) -> Result<(), AppError> {
    if request.connection_id.trim().is_empty() {
        return Err(AppError::invalid_request("connectionId must not be empty."));
    }
    if request.table.trim().is_empty() {
        return Err(AppError::invalid_request("Target table must not be empty."));
    }
    if request
        .schema
        .as_deref()
        .is_some_and(|schema| schema.trim().is_empty())
    {
        return Err(AppError::invalid_request(
            "Target schema must not be empty when provided.",
        ));
    }

    let mut pk_seen = HashSet::new();
    for column in &request.pk_columns {
        if column.trim().is_empty() {
            return Err(AppError::invalid_request(
                "Primary key column names must not be empty.",
            ));
        }
        if !pk_seen.insert(column.as_str()) {
            return Err(AppError::invalid_request(format!(
                "Duplicate primary key column '{column}'."
            )));
        }
    }

    let has_updates = !request.rows.is_empty();
    let has_inserts = !request.inserts.is_empty();
    let has_deletes = !request.deletes.is_empty();
    if !has_updates && !has_inserts && !has_deletes {
        return Err(AppError::invalid_request(
            "Batch update must contain at least one row change.",
        ));
    }
    if (has_updates || has_deletes) && request.pk_columns.is_empty() {
        return Err(AppError::invalid_request(
            "Primary key columns are required for batch updates and deletes.",
        ));
    }

    for (row_index, row) in request.rows.iter().enumerate() {
        let label = format!("Row {}", row_index + 1);
        validate_pk_values(&label, &row.pk_values, request.pk_columns.len())?;
        validate_assignments(&label, &row.assignments, true)?;
    }

    for (row_index, row) in request.inserts.iter().enumerate() {
        let label = format!("Insert row {}", row_index + 1);
        validate_insert_values(&label, &row.values)?;
    }

    for (row_index, row) in request.deletes.iter().enumerate() {
        let label = format!("Delete row {}", row_index + 1);
        validate_pk_values(&label, &row.pk_values, request.pk_columns.len())?;
    }

    Ok(())
}

fn validate_cell_value(value: &CellValue) -> Result<(), String> {
    match value {
        CellValue::Null | CellValue::Bool(_) | CellValue::Text(_) | CellValue::Json(_) => Ok(()),
        CellValue::I64(text) => text
            .parse::<i64>()
            .map(|_| ())
            .map_err(|_| format!("'{text}' is not a signed 64-bit integer.")),
        CellValue::F64(number) => {
            if number.is_finite() {
                Ok(())
            } else {
                Err("Floating-point values must be finite.".to_owned())
            }
        }
        CellValue::Bytes(base64) => base64_decode(base64)
            .map(|_| ())
            .map_err(|error| format!("Invalid base64 bytes value: {error}")),
    }
}

/// Quotes a SQL identifier with double quotes (valid for PostgreSQL and SQLite).
pub fn quote_identifier(name: &str) -> String {
    let mut quoted = String::with_capacity(name.len() + 2);
    quoted.push('"');
    for character in name.chars() {
        if character == '"' {
            quoted.push('"');
        }
        quoted.push(character);
    }
    quoted.push('"');
    quoted
}

pub fn qualified_table(schema: Option<&str>, table: &str) -> String {
    match schema {
        Some(schema) => format!("{}.{}", quote_identifier(schema), quote_identifier(table)),
        None => quote_identifier(table),
    }
}

/// Builds the exact parameterized `UPDATE` SQL for one row.
///
/// `assignment_columns` are bound to parameters `1..=n`, followed by
/// `pk_columns` bound to the remaining parameters in order.
pub fn build_update_sql(
    style: PlaceholderStyle,
    schema: Option<&str>,
    table: &str,
    assignment_columns: &[String],
    pk_columns: &[String],
) -> String {
    let mut parameter_index = 1usize;
    let mut set_clauses = Vec::with_capacity(assignment_columns.len());
    for column in assignment_columns {
        set_clauses.push(format!(
            "{} = {}",
            quote_identifier(column),
            style.placeholder(parameter_index)
        ));
        parameter_index += 1;
    }

    let mut where_clauses = Vec::with_capacity(pk_columns.len());
    for column in pk_columns {
        where_clauses.push(format!(
            "{} = {}",
            quote_identifier(column),
            style.placeholder(parameter_index)
        ));
        parameter_index += 1;
    }

    format!(
        "UPDATE {} SET {} WHERE {}",
        qualified_table(schema, table),
        set_clauses.join(", "),
        where_clauses.join(" AND ")
    )
}

/// Builds the parameterized `INSERT` SQL for one row. Empty `columns` produces
/// `INSERT ... DEFAULT VALUES`; otherwise only the supplied columns are named so
/// omitted columns receive their database defaults (including auto-increment PKs).
pub fn build_insert_sql(
    style: PlaceholderStyle,
    schema: Option<&str>,
    table: &str,
    columns: &[String],
) -> String {
    let target = qualified_table(schema, table);
    if columns.is_empty() {
        return format!("INSERT INTO {target} DEFAULT VALUES");
    }
    let column_list = columns
        .iter()
        .map(|column| quote_identifier(column))
        .collect::<Vec<_>>()
        .join(", ");
    let placeholders = (1..=columns.len())
        .map(|index| style.placeholder(index))
        .collect::<Vec<_>>()
        .join(", ");
    format!("INSERT INTO {target} ({column_list}) VALUES ({placeholders})")
}

/// Builds the parameterized `DELETE` SQL for one row identified by its PK.
pub fn build_delete_sql(
    style: PlaceholderStyle,
    schema: Option<&str>,
    table: &str,
    pk_columns: &[String],
) -> String {
    let where_clauses = pk_columns
        .iter()
        .enumerate()
        .map(|(index, column)| {
            format!(
                "{} = {}",
                quote_identifier(column),
                style.placeholder(index + 1)
            )
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    format!(
        "DELETE FROM {} WHERE {where_clauses}",
        qualified_table(schema, table)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{RowDelete, RowInsert, RowUpdate};

    fn request_with_rows(rows: Vec<RowUpdate>) -> BatchUpdateRequest {
        BatchUpdateRequest {
            connection_id: "conn".to_owned(),
            database_name: None,
            schema: None,
            table: "items".to_owned(),
            pk_columns: vec!["id".to_owned()],
            rows,
            inserts: vec![],
            deletes: vec![],
        }
    }

    fn assignment(column: &str, value: CellValue) -> UpdateAssignment {
        UpdateAssignment {
            column: column.to_owned(),
            value,
        }
    }

    #[test]
    fn quotes_identifiers_and_builds_parameterized_statements() {
        assert_eq!(quote_identifier("users"), "\"users\"");
        assert_eq!(quote_identifier("weird\"name"), "\"weird\"\"name\"");

        let sql = build_update_sql(
            PlaceholderStyle::Postgres,
            Some("public"),
            "users",
            &["name".to_owned(), "age".to_owned()],
            &["id".to_owned()],
        );
        assert_eq!(
            sql,
            "UPDATE \"public\".\"users\" SET \"name\" = $1, \"age\" = $2 WHERE \"id\" = $3"
        );

        let sqlite = build_update_sql(
            PlaceholderStyle::Sqlite,
            None,
            "users",
            &["name".to_owned()],
            &["tenant_id".to_owned(), "id".to_owned()],
        );
        assert_eq!(
            sqlite,
            "UPDATE \"users\" SET \"name\" = ?1 WHERE \"tenant_id\" = ?2 AND \"id\" = ?3"
        );
    }

    #[test]
    fn builds_insert_and_delete_statements_with_defaults() {
        assert_eq!(
            build_insert_sql(
                PlaceholderStyle::Postgres,
                Some("public"),
                "users",
                &["email".to_owned(), "name".to_owned()],
            ),
            "INSERT INTO \"public\".\"users\" (\"email\", \"name\") VALUES ($1, $2)"
        );
        assert_eq!(
            build_insert_sql(PlaceholderStyle::Sqlite, None, "users", &[]),
            "INSERT INTO \"users\" DEFAULT VALUES"
        );
        assert_eq!(
            build_delete_sql(
                PlaceholderStyle::Sqlite,
                None,
                "orders",
                &["tenant_id".to_owned(), "id".to_owned()],
            ),
            "DELETE FROM \"orders\" WHERE \"tenant_id\" = ?1 AND \"id\" = ?2"
        );
    }

    #[test]
    fn validates_rows_values_and_duplicate_columns() {
        let valid = request_with_rows(vec![RowUpdate {
            pk_values: vec![CellValue::I64("1".to_owned())],
            assignments: vec![assignment("name", CellValue::Text("renamed".to_owned()))],
        }]);
        validate_request(&valid).expect("valid request");

        let wrong_pk_count = request_with_rows(vec![RowUpdate {
            pk_values: vec![],
            assignments: vec![assignment("name", CellValue::Null)],
        }]);
        assert!(validate_request(&wrong_pk_count).is_err());

        let duplicate = request_with_rows(vec![RowUpdate {
            pk_values: vec![CellValue::I64("1".to_owned())],
            assignments: vec![
                assignment("name", CellValue::Text("a".to_owned())),
                assignment("name", CellValue::Text("b".to_owned())),
            ],
        }]);
        assert!(validate_request(&duplicate).is_err());

        let bad_i64 = request_with_rows(vec![RowUpdate {
            pk_values: vec![CellValue::I64("1".to_owned())],
            assignments: vec![assignment(
                "big",
                CellValue::I64("9223372036854775808".to_owned()),
            )],
        }]);
        assert!(validate_request(&bad_i64).is_err());

        let empty_rows = request_with_rows(vec![]);
        assert!(validate_request(&empty_rows).is_err());
    }

    #[test]
    fn validates_mixed_insert_update_delete_requests() {
        let mut mixed = request_with_rows(vec![RowUpdate {
            pk_values: vec![CellValue::I64("1".to_owned())],
            assignments: vec![assignment("name", CellValue::Text("x".to_owned()))],
        }]);
        mixed.inserts = vec![
            RowInsert { values: vec![] },
            RowInsert {
                values: vec![InsertValue {
                    column: "name".to_owned(),
                    value: CellValue::Text("new".to_owned()),
                }],
            },
        ];
        mixed.deletes = vec![RowDelete {
            pk_values: vec![CellValue::I64("2".to_owned())],
        }];
        validate_request(&mixed).expect("valid mixed request");

        let mut duplicate_insert = mixed.clone();
        duplicate_insert.inserts = vec![RowInsert {
            values: vec![
                InsertValue {
                    column: "name".to_owned(),
                    value: CellValue::Null,
                },
                InsertValue {
                    column: "name".to_owned(),
                    value: CellValue::Null,
                },
            ],
        }];
        assert!(validate_request(&duplicate_insert).is_err());

        let mut bad_delete = mixed;
        bad_delete.deletes = vec![RowDelete { pk_values: vec![] }];
        assert!(validate_request(&bad_delete).is_err());

        let mut insert_only = BatchUpdateRequest {
            connection_id: "conn".to_owned(),
            database_name: None,
            schema: None,
            table: "items".to_owned(),
            pk_columns: vec![],
            rows: vec![],
            inserts: vec![RowInsert {
                values: vec![InsertValue {
                    column: "name".to_owned(),
                    value: CellValue::Text("new".to_owned()),
                }],
            }],
            deletes: vec![],
        };
        validate_request(&insert_only).expect("insert-only request does not require PKs");
        insert_only.deletes = vec![RowDelete {
            pk_values: vec![CellValue::I64("1".to_owned())],
        }];
        assert!(validate_request(&insert_only).is_err());
    }
}

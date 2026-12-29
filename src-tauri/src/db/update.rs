//! Driver-agnostic validation and SQL generation for atomic batch updates.

use std::collections::HashSet;

use crate::error::AppError;
use crate::models::{BatchUpdateRequest, CellValue};
use crate::util::encoding::base64_decode;

/// Placeholder syntax for generated `UPDATE` statements.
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

/// Validates a batch-update request before any database work begins.
pub fn validate_request(request: &BatchUpdateRequest) -> Result<(), AppError> {
    if request.connection_id.trim().is_empty() {
        return Err(AppError::invalid_request("connectionId must not be empty."));
    }
    if request.table.trim().is_empty() {
        return Err(AppError::invalid_request("Target table must not be empty."));
    }
    if request.schema.as_deref().is_some_and(|schema| schema.trim().is_empty()) {
        return Err(AppError::invalid_request(
            "Target schema must not be empty when provided.",
        ));
    }
    if request.pk_columns.is_empty() {
        return Err(AppError::invalid_request(
            "Primary key columns are required for batch updates.",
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

    if request.rows.is_empty() {
        return Err(AppError::invalid_request(
            "Batch update must contain at least one row.",
        ));
    }

    for (row_index, row) in request.rows.iter().enumerate() {
        let display_row = row_index + 1;
        if row.pk_values.len() != request.pk_columns.len() {
            return Err(AppError::invalid_request(format!(
                "Row {display_row} has {} primary key value(s) but {} primary key column(s).",
                row.pk_values.len(),
                request.pk_columns.len()
            )));
        }
        if row.assignments.is_empty() {
            return Err(AppError::invalid_request(format!(
                "Row {display_row} has no column assignments."
            )));
        }
        let mut columns_seen = HashSet::new();
        for assignment in &row.assignments {
            if assignment.column.trim().is_empty() {
                return Err(AppError::invalid_request(format!(
                    "Row {display_row} contains an assignment with an empty column name."
                )));
            }
            if !columns_seen.insert(assignment.column.as_str()) {
                return Err(AppError::invalid_request(format!(
                    "Row {display_row} assigns column '{}' more than once.",
                    assignment.column
                )));
            }
            validate_cell_value(&assignment.value).map_err(|message| {
                AppError::invalid_request(format!(
                    "Row {display_row}, column '{}': {message}",
                    assignment.column
                ))
            })?;
        }
        for value in &row.pk_values {
            validate_cell_value(value)
                .map_err(|message| AppError::invalid_request(format!("Row {display_row}: {message}")))?;
        }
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

fn qualified_table(schema: Option<&str>, table: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{RowUpdate, UpdateAssignment};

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

    fn request_with_rows(rows: Vec<RowUpdate>) -> BatchUpdateRequest {
        BatchUpdateRequest {
            connection_id: "conn".to_owned(),
            database_name: None,
            schema: None,
            table: "items".to_owned(),
            pk_columns: vec!["id".to_owned()],
            rows,
        }
    }

    fn assignment(column: &str, value: CellValue) -> UpdateAssignment {
        UpdateAssignment {
            column: column.to_owned(),
            value,
        }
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
}

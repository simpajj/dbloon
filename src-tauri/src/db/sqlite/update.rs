//! SQLite atomic batch writes with bound parameters and single-row checks.

use std::sync::{Arc, Mutex};

use rusqlite::types::{Assign, ToSql};
use rusqlite::Connection;

use crate::db::sqlite::query::map_sqlite_error;
use crate::db::update::{
    build_delete_sql, build_insert_sql, build_update_sql, validate_request, PlaceholderStyle,
};
use crate::error::{AppError, ErrorCode};
use crate::models::{BatchUpdateRequest, BatchUpdateResult, CellValue};
use crate::util::encoding::base64_decode;

/// Binds a `CellValue` as a SQLite parameter without precision loss.
pub struct SqliteCellParam<'a>(pub &'a CellValue);

impl ToSql for SqliteCellParam<'_> {
    fn to_sql(&self, assign: Assign) -> rusqlite::Result<()> {
        match self.0 {
            CellValue::Null => assign.assign_null(),
            CellValue::Bool(value) => assign.assign_int(i64::from(*value)),
            CellValue::I64(text) => {
                let value = text
                    .parse::<i64>()
                    .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
                assign.assign_int(value)
            }
            CellValue::F64(value) => assign.assign_real(*value),
            CellValue::Text(text) | CellValue::Json(text) => assign.assign_transient_text(text),
            CellValue::Bytes(encoded) => {
                let bytes = base64_decode(encoded).map_err(|error| {
                    rusqlite::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        error,
                    )))
                })?;
                assign.assign_transient_blob(&bytes)
            }
        }
    }
}

#[derive(Default)]
struct BatchCounts {
    updated: u64,
    inserted: u64,
    deleted: u64,
}

pub async fn execute_batch_update(
    connection: Arc<Mutex<Connection>>,
    request: BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError> {
    validate_request(&request)?;
    tokio::task::spawn_blocking(move || run_blocking(connection, &request))
        .await
        .map_err(|error| {
            AppError::internal(format!(
                "SQLite batch update task failed to complete: {error}"
            ))
        })?
}

fn run_blocking(
    connection: Arc<Mutex<Connection>>,
    request: &BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError> {
    let mut connection = connection
        .lock()
        .map_err(|_| AppError::internal("SQLite connection lock was poisoned."))?;
    let transaction = connection
        .transaction()
        .map_err(|error| map_sqlite_error(&error))?;

    let result = execute_changes(&transaction, request);
    match result {
        Ok(counts) => {
            transaction.commit().map_err(|error| {
                let app_error = map_sqlite_error(&error);
                AppError::new(
                    ErrorCode::QueryFailed,
                    format!("Could not commit batch update: {}", app_error.message),
                )
            })?;
            Ok(BatchUpdateResult {
                rows_updated: counts.updated.to_string(),
                rows_inserted: counts.inserted.to_string(),
                rows_deleted: counts.deleted.to_string(),
            })
        }
        Err(error) => {
            let _ = transaction.rollback();
            Err(error)
        }
    }
}

fn check_affected(
    operation: &str,
    row_index: usize,
    affected: usize,
    zero_detail: &str,
) -> Result<(), AppError> {
    if affected == 1 {
        return Ok(());
    }
    let display_row = row_index + 1;
    let message = if affected == 0 {
        format!(
            "{operation} for staged row {display_row} {zero_detail} The entire batch was rolled back."
        )
    } else if operation == "INSERT" {
        format!(
            "INSERT for staged row {display_row} affected {affected} rows (expected exactly 1). The entire batch was rolled back."
        )
    } else {
        format!(
            "{operation} for staged row {display_row} matched {affected} rows (expected exactly 1). The entire batch was rolled back."
        )
    };
    Err(AppError::new(ErrorCode::QueryFailed, message))
}

fn execute_changes(
    transaction: &rusqlite::Transaction<'_>,
    request: &BatchUpdateRequest,
) -> Result<BatchCounts, AppError> {
    let mut counts = BatchCounts::default();

    for (row_index, row) in request.rows.iter().enumerate() {
        let assignment_columns: Vec<String> = row
            .assignments
            .iter()
            .map(|assignment| assignment.column.clone())
            .collect();
        let sql = build_update_sql(
            PlaceholderStyle::Sqlite,
            request.schema.as_deref(),
            &request.table,
            &assignment_columns,
            &request.pk_columns,
        );
        let params: Vec<SqliteCellParam<'_>> = row
            .assignments
            .iter()
            .map(|assignment| SqliteCellParam(&assignment.value))
            .chain(row.pk_values.iter().map(SqliteCellParam))
            .collect();
        let affected = transaction
            .execute(&sql, rusqlite::params_from_iter(params))
            .map_err(|error| map_sqlite_error(&error))?;
        check_affected(
            "UPDATE",
            row_index,
            affected,
            "matched 0 rows; the row may have been deleted or its primary key changed.",
        )?;
        counts.updated += 1;
    }

    for (row_index, row) in request.inserts.iter().enumerate() {
        let columns: Vec<String> = row
            .values
            .iter()
            .map(|entry| entry.column.clone())
            .collect();
        let sql = build_insert_sql(
            PlaceholderStyle::Sqlite,
            request.schema.as_deref(),
            &request.table,
            &columns,
        );
        let params: Vec<SqliteCellParam<'_>> = row
            .values
            .iter()
            .map(|entry| SqliteCellParam(&entry.value))
            .collect();
        let affected = transaction
            .execute(&sql, rusqlite::params_from_iter(params))
            .map_err(|error| map_sqlite_error(&error))?;
        check_affected(
            "INSERT",
            row_index,
            affected,
            "affected 0 rows (expected exactly 1).",
        )?;
        counts.inserted += 1;
    }

    for (row_index, row) in request.deletes.iter().enumerate() {
        let sql = build_delete_sql(
            PlaceholderStyle::Sqlite,
            request.schema.as_deref(),
            &request.table,
            &request.pk_columns,
        );
        let params: Vec<SqliteCellParam<'_>> =
            row.pk_values.iter().map(SqliteCellParam).collect();
        let affected = transaction
            .execute(&sql, rusqlite::params_from_iter(params))
            .map_err(|error| map_sqlite_error(&error))?;
        check_affected(
            "DELETE",
            row_index,
            affected,
            "matched 0 rows; the row may have been deleted or its primary key changed.",
        )?;
        counts.deleted += 1;
    }

    Ok(counts)
}

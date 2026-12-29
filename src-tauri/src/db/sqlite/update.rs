//! SQLite atomic batch updates with bound parameters and single-row checks.

use std::sync::{Arc, Mutex};

use rusqlite::types::{Assign, ToSql};
use rusqlite::Connection;

use crate::db::sqlite::query::map_sqlite_error;
use crate::db::update::{build_update_sql, validate_request, PlaceholderStyle};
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
                let value = text.parse::<i64>().map_err(|error| {
                    rusqlite::Error::ToSqlConversionFailure(Box::new(error))
                })?;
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

pub async fn execute_batch_update(
    connection: Arc<Mutex<Connection>>,
    request: BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError> {
    validate_request(&request)?;
    tokio::task::spawn_blocking(move || run_blocking(connection, &request))
        .await
        .map_err(|error| {
            AppError::internal(format!("SQLite batch update task failed to complete: {error}"))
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

    let result = execute_rows(&transaction, request);
    match result {
        Ok(rows_updated) => {
            transaction.commit().map_err(|error| {
                let app_error = map_sqlite_error(&error);
                AppError::new(
                    ErrorCode::QueryFailed,
                    format!("Could not commit batch update: {}", app_error.message),
                )
            })?;
            Ok(BatchUpdateResult {
                rows_updated: rows_updated.to_string(),
            })
        }
        Err(error) => {
            let _ = transaction.rollback();
            Err(error)
        }
    }
}

fn execute_rows(
    transaction: &rusqlite::Transaction<'_>,
    request: &BatchUpdateRequest,
) -> Result<u64, AppError> {
    let mut rows_updated = 0u64;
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
        if affected != 1 {
            let display_row = row_index + 1;
            let message = if affected == 0 {
                format!(
                    "UPDATE for staged row {display_row} matched 0 rows; the row may have been deleted or its primary key changed. The entire batch was rolled back."
                )
            } else {
                format!(
                    "UPDATE for staged row {display_row} matched {affected} rows (expected exactly 1). The entire batch was rolled back."
                )
            };
            return Err(AppError::new(ErrorCode::QueryFailed, message));
        }
        rows_updated += 1;
    }
    Ok(rows_updated)
}

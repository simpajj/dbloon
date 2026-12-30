//! PostgreSQL atomic batch writes using parameterized statements.
//!
//! Cell values are sent as PostgreSQL text-format bind parameters for the
//! server-inferred target column types. This keeps `numeric`, `int8`, `json`,
//! `jsonb`, dates, enums, and extension types exact while never interpolating
//! user values into SQL.

use std::error::Error;
use std::fmt;

use bytes::BytesMut;
use tokio_postgres::types::{Format, IsNull, ToSql, Type};
use tokio_postgres::Client;

use crate::db::postgres::query::map_pg_error;
use crate::db::update::{
    build_delete_sql, build_insert_sql, build_update_sql, validate_request, PlaceholderStyle,
};
use crate::error::{AppError, ErrorCode};
use crate::models::{BatchUpdateRequest, BatchUpdateResult, CellValue};
use crate::util::encoding::base64_decode;

/// A bound PostgreSQL text-format parameter wrapping a `CellValue`.
pub(crate) struct PgCellParam<'a>(pub(crate) &'a CellValue);

impl fmt::Debug for PgCellParam<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PgCellParam")
            .field("value", &self.0)
            .finish()
    }
}

fn param_error(message: impl Into<String>) -> Box<dyn Error + Sync + Send> {
    Box::new(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        message.into(),
    ))
}

impl ToSql for PgCellParam<'_> {
    fn to_sql(
        &self,
        _ty: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        match self.0 {
            CellValue::Null => Ok(IsNull::Yes),
            CellValue::Bool(value) => {
                out.extend_from_slice(if *value { b"true" } else { b"false" });
                Ok(IsNull::No)
            }
            CellValue::I64(text) => {
                text.parse::<i64>()
                    .map_err(|_| param_error("Invalid 64-bit integer parameter."))?;
                out.extend_from_slice(text.as_bytes());
                Ok(IsNull::No)
            }
            CellValue::F64(value) => {
                if !value.is_finite() {
                    return Err(param_error("Floating-point parameter must be finite."));
                }
                out.extend_from_slice(value.to_string().as_bytes());
                Ok(IsNull::No)
            }
            CellValue::Text(text) | CellValue::Json(text) => {
                out.extend_from_slice(text.as_bytes());
                Ok(IsNull::No)
            }
            CellValue::Bytes(encoded) => {
                let bytes = base64_decode(encoded)
                    .map_err(|error| param_error(format!("Invalid base64 bytes: {error}")))?;
                out.extend_from_slice(b"\\x");
                for byte in bytes {
                    const HEX: &[u8; 16] = b"0123456789abcdef";
                    out.extend_from_slice(&[HEX[(byte >> 4) as usize], HEX[(byte & 0x0f) as usize]]);
                }
                Ok(IsNull::No)
            }
        }
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }

    fn to_sql_checked(
        &self,
        ty: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        self.to_sql(ty, out)
    }

    fn encode_format(&self, _ty: &Type) -> Format {
        Format::Text
    }
}

#[derive(Default)]
struct BatchCounts {
    updated: u64,
    inserted: u64,
    deleted: u64,
}

pub async fn execute_batch_update(
    client: &Client,
    request: &BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError> {
    validate_request(request)?;
    client
        .batch_execute("BEGIN")
        .await
        .map_err(|error| map_pg_error(&error))?;

    let result = execute_changes(client, request).await;
    match result {
        Ok(counts) => match client.batch_execute("COMMIT").await {
            Ok(()) => Ok(BatchUpdateResult {
                rows_updated: counts.updated.to_string(),
                rows_inserted: counts.inserted.to_string(),
                rows_deleted: counts.deleted.to_string(),
            }),
            Err(error) => {
                let _ = client.batch_execute("ROLLBACK").await;
                Err(map_pg_error(&error))
            }
        },
        Err(error) => {
            let _ = client.batch_execute("ROLLBACK").await;
            Err(error)
        }
    }
}

fn check_affected(
    operation: &str,
    row_index: usize,
    affected: u64,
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

async fn execute_changes(
    client: &Client,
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
            PlaceholderStyle::Postgres,
            request.schema.as_deref(),
            &request.table,
            &assignment_columns,
            &request.pk_columns,
        );
        let params: Vec<PgCellParam<'_>> = row
            .assignments
            .iter()
            .map(|assignment| PgCellParam(&assignment.value))
            .chain(row.pk_values.iter().map(PgCellParam))
            .collect();
        let param_refs: Vec<&(dyn ToSql + Sync)> = params
            .iter()
            .map(|param| param as &(dyn ToSql + Sync))
            .collect();
        let affected = client
            .execute(sql.as_str(), &param_refs)
            .await
            .map_err(|error| map_pg_error(&error))?;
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
            PlaceholderStyle::Postgres,
            request.schema.as_deref(),
            &request.table,
            &columns,
        );
        let params: Vec<PgCellParam<'_>> = row
            .values
            .iter()
            .map(|entry| PgCellParam(&entry.value))
            .collect();
        let param_refs: Vec<&(dyn ToSql + Sync)> = params
            .iter()
            .map(|param| param as &(dyn ToSql + Sync))
            .collect();
        let affected = client
            .execute(sql.as_str(), &param_refs)
            .await
            .map_err(|error| map_pg_error(&error))?;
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
            PlaceholderStyle::Postgres,
            request.schema.as_deref(),
            &request.table,
            &request.pk_columns,
        );
        let params: Vec<PgCellParam<'_>> =
            row.pk_values.iter().map(PgCellParam).collect();
        let param_refs: Vec<&(dyn ToSql + Sync)> = params
            .iter()
            .map(|param| param as &(dyn ToSql + Sync))
            .collect();
        let affected = client
            .execute(sql.as_str(), &param_refs)
            .await
            .map_err(|error| map_pg_error(&error))?;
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

//! PostgreSQL atomic batch updates using parameterized statements.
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
use crate::db::update::{build_update_sql, validate_request, PlaceholderStyle};
use crate::error::{AppError, ErrorCode};
use crate::models::{BatchUpdateRequest, BatchUpdateResult, CellValue};
use crate::util::encoding::base64_decode;

/// A bound PostgreSQL text-format parameter wrapping a `CellValue`.
struct PgCellParam<'a>(&'a CellValue);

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

pub async fn execute_batch_update(
    client: &Client,
    request: &BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError> {
    validate_request(request)?;
    client
        .batch_execute("BEGIN")
        .await
        .map_err(|error| map_pg_error(&error))?;

    let result = execute_rows(client, request).await;
    match result {
        Ok(rows_updated) => match client.batch_execute("COMMIT").await {
            Ok(()) => Ok(BatchUpdateResult {
                rows_updated: rows_updated.to_string(),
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

async fn execute_rows(
    client: &Client,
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

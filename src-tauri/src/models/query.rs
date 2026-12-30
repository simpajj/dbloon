use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::AppError;
use crate::models::{CellValue, ColumnMeta, ConnectionId};

pub type QueryId = String;

/// Default row cap applied when `QueryRequest.row_cap` is absent.
pub const DEFAULT_ROW_CAP: u32 = 10_000;
/// Hard maximum row cap enforced by the backend.
pub const MAX_ROW_CAP: u32 = 100_000;
/// Target maximum rows per streamed batch.
pub const ROW_BATCH_ROWS: usize = 256;
/// Soft target payload size per batch (1 MiB), used by the batching layer.
pub const ROW_BATCH_TARGET_BYTES: usize = 1024 * 1024;

/// One user-supplied parameter binding.
///
/// `name` is the canonical placeholder token: `:name` for named parameters or
/// `$1` for PostgreSQL-style positional parameters. Values are lossless
/// `CellValue`s (64-bit integers and exact decimals stay strings).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryParam {
    /// Canonical placeholder token (`:name` or `$1`).
    pub name: String,
    pub value: CellValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryRequest {
    pub query_id: QueryId,
    pub connection_id: ConnectionId,
    /// Target database for this tab's query. `None` uses the connection's
    /// configured default database (or `"main"` for SQLite).
    #[serde(default)]
    pub database_name: Option<String>,
    /// Exactly one SQL statement.
    pub sql: String,
    /// Effective row cap = this value clamped to `1..=MAX_ROW_CAP`, or
    /// `DEFAULT_ROW_CAP` when absent. `Some(0)` is invalid.
    #[serde(default)]
    pub row_cap: Option<u32>,
    /// User-supplied placeholder bindings. `None` leaves SQL untouched for
    /// full backward compatibility with parameter-free requests.
    #[serde(default)]
    pub params: Option<Vec<QueryParam>>,
    /// Whether to append this execution to `history.db`. `None` defaults to
    /// `true`; Watch refreshes pass `Some(false)` so background polling does not
    /// spam query history.
    #[serde(default)]
    pub record_history: Option<bool>,
}

impl QueryRequest {
    /// Returns the effective row cap for this request, rejecting `Some(0)`.
    pub fn effective_row_cap(&self) -> Result<u32, AppError> {
        match self.row_cap {
            None => Ok(DEFAULT_ROW_CAP),
            Some(0) => Err(AppError::invalid_request(
                "rowCap must be at least 1 (or omitted for the default).",
            )),
            Some(cap) => Ok(cap.min(MAX_ROW_CAP)),
        }
    }
}

/// Result of a read-only SQL query executed against an in-memory result
/// snapshot (`result_snapshot_query`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct LocalQueryResult {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<CellValue>>,
    pub duration_ms: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryBatch {
    pub query_id: QueryId,
    /// Contiguous batch index starting at 0.
    pub batch_index: u64,
    pub rows: Vec<Vec<CellValue>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryStats {
    pub query_id: QueryId,
    pub rows_returned: u64,
    /// Affected-row count as a decimal string, or `null` when not applicable.
    pub rows_affected: Option<String>,
    pub duration_ms: u64,
    pub canceled: bool,
    pub truncated: bool,
    /// Effective cap enforced by the backend.
    pub row_cap: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum QueryEvent {
    Started {
        query_id: QueryId,
        columns: Vec<ColumnMeta>,
    },
    Batch {
        batch: QueryBatch,
    },
    Finished {
        query_id: QueryId,
        stats: QueryStats,
    },
    Failed {
        query_id: QueryId,
        error: AppError,
    },
}

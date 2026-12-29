use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::models::{ConnectionId, DbDriver};

/// Terminal outcome recorded for an executed query.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum HistoryStatus {
    Success,
    Canceled,
    Failed,
    Truncated,
}

/// One persisted local query-history entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: i64,
    pub connection_id: ConnectionId,
    pub connection_name: String,
    pub driver: DbDriver,
    pub sql: String,
    /// Unix epoch milliseconds (UTC).
    pub executed_at: u64,
    pub duration_ms: u64,
    pub rows_returned: u64,
    pub status: HistoryStatus,
    pub error_message: Option<String>,
}

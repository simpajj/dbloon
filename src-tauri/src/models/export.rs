use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::models::query::QueryId;

/// Streaming export format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
    Jsonl,
}

impl ExportFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Json => "json",
            Self::Jsonl => "jsonl",
        }
    }
}

/// Summary returned by `query_export` after a completed or cancelled export.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryExportResult {
    pub query_id: QueryId,
    pub format: ExportFormat,
    pub destination_path: String,
    pub rows_exported: u64,
    pub bytes_written: u64,
    pub duration_ms: u64,
    /// True when the export was cancelled; the partial file was removed.
    pub canceled: bool,
}

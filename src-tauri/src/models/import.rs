use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::models::query::QueryId;
use crate::models::{ConnectionId, ExportFormat};

/// Import execution strategy. PostgreSQL CSV imports can opt into server-side
/// `COPY ... FROM STDIN`; all other imports use transactional parameterized
/// `INSERT`s. SQLite always uses a transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub enum ImportMode {
    #[default]
    Transactional,
    UseCopy,
}

/// How row-level insert failures are handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum ImportErrorMode {
    #[default]
    Rollback,
    Skip,
}

/// Maps one source column (CSV position or JSON/JSONL object key) to a target
/// table column. `targetColumn = null` skips the source field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMapping {
    /// Zero-based source column index (used for CSV).
    pub source_index: usize,
    /// Source column name or JSON/JSONL object key (used for JSON/JSONL and UI preview).
    pub source_name: String,
    /// Target table column name, or `null` to skip this source field.
    pub target_column: Option<String>,
}

/// Request for `table_import`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    /// Client-generated UUID used for cancellation via `query_cancel`.
    pub query_id: QueryId,
    pub connection_id: ConnectionId,
    /// Target database; `null` uses the connection's configured default.
    #[serde(default)]
    pub database_name: Option<String>,
    /// Target PostgreSQL schema; ignored for SQLite. `null` resolves through
    /// the connection's search path (or SQLite's `main`).
    #[serde(default)]
    pub schema: Option<String>,
    pub table: String,
    /// Absolute path chosen through the native macOS Open dialog.
    pub source_path: String,
    /// `csv`, `json`, or `jsonl`.
    pub format: ExportFormat,
    /// Whether the first CSV record contains column names.
    #[serde(default)]
    pub has_header: bool,
    /// Single-character CSV delimiter; defaults to `,`.
    #[serde(default)]
    pub delimiter: Option<String>,
    /// Ordered source-to-target mapping; unmapped/skipped fields are omitted.
    pub column_mapping: Vec<ColumnMapping>,
    /// PostgreSQL CSV only: opt into server-side `COPY ... FROM STDIN`.
    #[serde(default)]
    pub mode: ImportMode,
    /// Roll back the whole import on the first row error, or skip bad rows.
    #[serde(default)]
    pub on_error: ImportErrorMode,
}

/// Progress event delivered through `on_progress` during an import.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub query_id: QueryId,
    pub rows_processed: u64,
    pub elapsed_ms: u64,
}

/// Summary returned by `table_import` after completion or cancellation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub query_id: QueryId,
    pub rows_imported: u64,
    pub rows_skipped: u64,
    pub elapsed_ms: u64,
    /// True when the import was cancelled and the transaction was rolled back.
    pub canceled: bool,
    /// True when PostgreSQL server-side `COPY ... FROM STDIN` performed the import.
    pub used_copy: bool,
}

/// Result of `import_preview_file`: detected source columns/keys and a small
/// sample of rows (values are display strings, or `null` for NULL/missing).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    /// True when the source contains more rows than the requested preview limit.
    pub truncated: bool,
}

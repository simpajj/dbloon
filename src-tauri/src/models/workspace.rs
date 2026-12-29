use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::models::ConnectionId;

/// One persisted query tab in the local workspace database.
///
/// Result rows are intentionally not persisted — only tab metadata, SQL text,
/// connection/database association, workbook linkage, order, and active state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTab {
    pub id: String,
    pub title: String,
    pub custom_title: Option<String>,
    pub sql: String,
    pub connection_id: Option<ConnectionId>,
    pub database_name: Option<String>,
    pub workbook_id: Option<String>,
    pub workbook_query_id: Option<String>,
    pub sort_order: u32,
    pub is_active: bool,
    pub cursor_offset: Option<u32>,
    /// Unix epoch milliseconds (UTC).
    pub updated_at: u64,
}

/// A connection-independent workbook container.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct Workbook {
    pub id: String,
    pub name: String,
    /// Unix epoch milliseconds (UTC).
    pub created_at: u64,
    pub updated_at: u64,
}

/// A saved SQL query inside a workbook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct WorkbookQuery {
    pub id: String,
    pub workbook_id: String,
    pub title: String,
    pub sql: String,
    pub sort_order: u32,
    pub updated_at: u64,
}

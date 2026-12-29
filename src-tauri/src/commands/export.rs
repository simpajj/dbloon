//! Streaming query export command.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::query::QueryId;
use crate::models::{ConnectionId, ExportFormat, QueryExportResult};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Streams a query result directly to `destination_path` in the requested
/// format. Cancellable via `query_cancel(query_id)`; partial files are removed.
#[tauri::command]
pub async fn query_export(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    sql: String,
    format: ExportFormat,
    destination_path: String,
    query_id: QueryId,
) -> Result<QueryExportResult, AppError> {
    state
        .export_query_in_database(
            connection_id,
            database_name,
            sql,
            format,
            destination_path,
            query_id,
        )
        .await
}

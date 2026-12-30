//! In-memory result snapshot commands (Query-Your-Results local SQL).

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{CellValue, ColumnMeta, LocalQueryResult};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Creates (or replaces) an in-memory SQLite snapshot of loaded result rows.
#[tauri::command]
pub async fn result_snapshot_create(
    state: ManagerState<'_>,
    snapshot_id: String,
    columns: Vec<ColumnMeta>,
    rows: Vec<Vec<CellValue>>,
) -> Result<(), AppError> {
    let manager = Arc::clone(&state);
    tokio::task::spawn_blocking(move || {
        manager.result_snapshot_create(snapshot_id, columns, rows)
    })
    .await
    .map_err(|error| {
        AppError::internal(format!(
            "Result snapshot task failed to complete: {error}"
        ))
    })?
}

/// Executes one read-only SQL statement against a result snapshot.
#[tauri::command]
pub async fn result_snapshot_query(
    state: ManagerState<'_>,
    snapshot_id: String,
    sql: String,
    row_cap: Option<u32>,
) -> Result<LocalQueryResult, AppError> {
    state
        .result_snapshot_query(snapshot_id, sql, row_cap)
        .await
}

/// Drops an in-memory result snapshot, freeing its SQLite connection.
/// Idempotent for unknown snapshot IDs.
#[tauri::command]
pub fn result_snapshot_drop(
    state: ManagerState<'_>,
    snapshot_id: String,
) -> Result<(), AppError> {
    state.result_snapshot_drop(snapshot_id)
}

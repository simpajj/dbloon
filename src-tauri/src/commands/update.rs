//! Batch update command for inline cell editing.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{BatchUpdateRequest, BatchUpdateResult};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Executes staged cell edits atomically inside a single transaction with
/// bound parameters and exactly-one-row checks.
#[tauri::command]
pub async fn execute_batch_update(
    state: ManagerState<'_>,
    request: BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError> {
    let manager = Arc::clone(&state);
    manager.execute_batch_update(request).await
}

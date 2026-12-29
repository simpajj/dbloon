//! Local query history commands.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{ConnectionId, QueryHistoryEntry};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Lists recorded queries newest-first, optionally filtered by substring
/// search and/or connection id.
#[tauri::command]
pub fn history_list(
    state: ManagerState<'_>,
    search: Option<String>,
    connection_id: Option<ConnectionId>,
    limit: Option<u32>,
) -> Result<Vec<QueryHistoryEntry>, AppError> {
    state.history_list(search.as_deref(), connection_id.as_deref(), limit)
}

/// Deletes one history entry. Returns whether a row was removed.
#[tauri::command]
pub fn history_delete(state: ManagerState<'_>, id: i64) -> Result<bool, AppError> {
    state.history_delete(id)
}

/// Clears all history, or history for one connection. Returns the number of
/// deleted entries.
#[tauri::command]
pub fn history_clear(
    state: ManagerState<'_>,
    connection_id: Option<ConnectionId>,
) -> Result<u64, AppError> {
    state.history_clear(connection_id.as_deref())
}

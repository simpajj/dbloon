//! Query execution and cancellation commands.

use std::sync::Arc;

use tauri::ipc::Channel;
use tauri::State;

use crate::error::AppError;
use crate::ipc::query_bridge;
use crate::models::query::{QueryEvent, QueryId, QueryRequest};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Executes a single SQL statement and streams `QueryEvent`s to `on_event`.
/// Pre-acceptance validation failures reject the invoke; post-acceptance
/// errors are delivered as `QueryEvent::Failed` and the command resolves once
/// the terminal event has been sent.
#[tauri::command]
pub async fn query_execute(
    state: ManagerState<'_>,
    request: QueryRequest,
    on_event: Channel<QueryEvent>,
) -> Result<(), AppError> {
    let manager = Arc::clone(&state);
    query_bridge::forward_query(manager, request, on_event).await
}

/// Requests cancellation for the active query with `query_id`. Returns `true`
/// if an active query was found, `false` if it already finished or is unknown.
#[tauri::command]
pub async fn query_cancel(state: ManagerState<'_>, query_id: QueryId) -> Result<bool, AppError> {
    state.cancel_query(&query_id).await
}

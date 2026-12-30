//! PostgreSQL live session inspection and backend control commands.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{ConnectionId, PgSessionInfo};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Lists live PostgreSQL sessions from `pg_stat_activity`.
/// `database_name` selects the connection database used for the inspection.
#[tauri::command]
pub async fn pg_list_sessions(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
) -> Result<Vec<PgSessionInfo>, AppError> {
    let manager = Arc::clone(&state);
    manager
        .pg_list_sessions(&connection_id, database_name.as_deref())
        .await
}

/// Requests cancellation of another PostgreSQL backend via `pg_cancel_backend`.
#[tauri::command]
pub async fn pg_cancel_backend(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    pid: i32,
) -> Result<bool, AppError> {
    let manager = Arc::clone(&state);
    manager.pg_cancel_backend(&connection_id, pid).await
}

/// Terminates another PostgreSQL backend via `pg_terminate_backend`.
#[tauri::command]
pub async fn pg_terminate_backend(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    pid: i32,
) -> Result<bool, AppError> {
    let manager = Arc::clone(&state);
    manager.pg_terminate_backend(&connection_id, pid).await
}

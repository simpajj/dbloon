use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{ConnectionConfig, ConnectionId, ConnectionInfo, ConnectionTestResult};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

async fn run_blocking<T, F>(operation: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| AppError::internal(format!("Background operation failed: {error}")))?
}

/// Lists saved non-secret connection metadata.
#[tauri::command]
pub fn list_connections(state: ManagerState<'_>) -> Result<Vec<ConnectionConfig>, AppError> {
    state.list_connections()
}

/// Creates or updates saved metadata and optionally saves the PostgreSQL
/// password and SSH password/passphrase in the macOS Keychain (keyed by the
/// connection UUID and `ssh:<connection UUID>` respectively).
#[tauri::command]
pub async fn save_connection(
    state: ManagerState<'_>,
    config: ConnectionConfig,
    password: Option<String>,
    ssh_secret: Option<String>,
) -> Result<ConnectionConfig, AppError> {
    let manager = Arc::clone(&state);
    run_blocking(move || manager.save_connection(config, password, ssh_secret)).await
}

/// Deletes saved metadata, closes an active session, and deletes the Keychain
/// credential. Idempotent for unknown IDs.
#[tauri::command]
pub async fn delete_connection(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
) -> Result<(), AppError> {
    let manager = Arc::clone(&state);
    run_blocking(move || manager.delete_connection(&connection_id)).await
}

/// Tests a connection configuration without saving or registering a session.
/// `password_override` and `ssh_secret_override` take precedence over any
/// saved Keychain credentials.
#[tauri::command]
pub async fn test_connection(
    state: ManagerState<'_>,
    config: ConnectionConfig,
    password_override: Option<String>,
    ssh_secret_override: Option<String>,
) -> Result<ConnectionTestResult, AppError> {
    let manager = Arc::clone(&state);
    manager
        .test_connection(config, password_override, ssh_secret_override)
        .await
}

/// Opens and registers a saved connection. Calling this for an already-connected
/// ID returns the existing connection info.
#[tauri::command]
pub async fn connect(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
) -> Result<ConnectionInfo, AppError> {
    let manager = Arc::clone(&state);
    manager.connect(&connection_id).await
}

/// Closes an active connection (all databases). Idempotent for unknown IDs.
#[tauri::command]
pub async fn disconnect(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
) -> Result<(), AppError> {
    let manager = Arc::clone(&state);
    run_blocking(move || manager.disconnect(&connection_id)).await
}

/// Lists selectable databases for a connection. PostgreSQL queries
/// `pg_database`; SQLite returns `["main"]`.
#[tauri::command]
pub async fn list_databases(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
) -> Result<Vec<String>, AppError> {
    let manager = Arc::clone(&state);
    manager.list_databases(&connection_id).await
}

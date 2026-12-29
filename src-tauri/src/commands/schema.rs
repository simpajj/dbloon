//! Schema introspection commands.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{ColumnMeta, ConnectionId, NodeId, SchemaNode};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Returns the root nodes for a live connection.
#[tauri::command]
pub async fn schema_get_roots(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
) -> Result<Vec<SchemaNode>, AppError> {
    let manager = Arc::clone(&state);
    manager.schema_get_roots(&connection_id).await
}

/// Lazily loads the immediate children of a schema tree node.
#[tauri::command]
pub async fn schema_get_children(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    node_id: NodeId,
) -> Result<Vec<SchemaNode>, AppError> {
    let manager = Arc::clone(&state);
    manager.schema_get_children(&connection_id, &node_id).await
}

/// Returns ordered column metadata for a table, view, or materialized view node.
#[tauri::command]
pub async fn schema_get_columns(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    node_id: NodeId,
) -> Result<Vec<ColumnMeta>, AppError> {
    let manager = Arc::clone(&state);
    manager.schema_get_columns(&connection_id, &node_id).await
}

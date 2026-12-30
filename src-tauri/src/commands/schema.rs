//! Schema introspection commands.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{
    ColumnMeta, ConnectionId, ForeignKeyMeta, NodeId, RelationInfo, SchemaNode,
};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Returns the root nodes for a live connection.
#[tauri::command]
pub async fn schema_get_roots(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
) -> Result<Vec<SchemaNode>, AppError> {
    let manager = Arc::clone(&state);
    manager
        .schema_get_roots_in(&connection_id, database_name.as_deref())
        .await
}

/// Lazily loads the immediate children of a schema tree node.
#[tauri::command]
pub async fn schema_get_children(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    node_id: NodeId,
) -> Result<Vec<SchemaNode>, AppError> {
    let manager = Arc::clone(&state);
    manager
        .schema_get_children_in(&connection_id, database_name.as_deref(), &node_id)
        .await
}

/// Returns ordered column metadata for a table, view, or materialized view node.
#[tauri::command]
pub async fn schema_get_columns(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    node_id: NodeId,
) -> Result<Vec<ColumnMeta>, AppError> {
    let manager = Arc::clone(&state);
    manager
        .schema_get_columns_in(&connection_id, database_name.as_deref(), &node_id)
        .await
}

/// Returns stored/reconstructed DDL for a table, view, materialized view, index, or trigger node.
#[tauri::command]
pub async fn schema_get_ddl(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    node_id: NodeId,
) -> Result<String, AppError> {
    let manager = Arc::clone(&state);
    manager
        .schema_get_ddl_in(&connection_id, database_name.as_deref(), &node_id)
        .await
}

/// Resolves a table/view by name and returns its column and primary-key metadata.
#[tauri::command]
pub async fn schema_get_relation_info(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    schema: Option<String>,
    name: String,
) -> Result<RelationInfo, AppError> {
    let manager = Arc::clone(&state);
    manager
        .schema_get_relation_info_in(&connection_id, database_name.as_deref(), schema, name)
        .await
}

/// Returns column-to-column foreign-key mappings for a table or view.
#[tauri::command]
pub async fn schema_get_foreign_keys(
    state: ManagerState<'_>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    schema: Option<String>,
    table: String,
) -> Result<Vec<ForeignKeyMeta>, AppError> {
    let manager = Arc::clone(&state);
    manager
        .schema_get_foreign_keys_in(&connection_id, database_name.as_deref(), schema, table)
        .await
}

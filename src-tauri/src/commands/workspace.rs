//! Workspace tab persistence and connection-independent workbook commands.

use std::sync::Arc;

use tauri::State;

use crate::error::AppError;
use crate::models::{Workbook, WorkbookQuery, WorkspaceTab};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Loads persisted workspace tabs (metadata and SQL only; results are never saved).
#[tauri::command]
pub fn workspace_load_tabs(state: ManagerState<'_>) -> Result<Vec<WorkspaceTab>, AppError> {
    state.workspace_load_tabs()
}

/// Atomically replaces persisted workspace tabs and active-tab state.
#[tauri::command]
pub fn workspace_save_tabs(
    state: ManagerState<'_>,
    tabs: Vec<WorkspaceTab>,
    active_tab_id: Option<String>,
) -> Result<(), AppError> {
    state.workspace_save_tabs(&tabs, active_tab_id.as_deref())
}

/// Lists connection-independent workbooks.
#[tauri::command]
pub fn workbook_list(state: ManagerState<'_>) -> Result<Vec<Workbook>, AppError> {
    state.workbook_list()
}

/// Lists saved queries for one workbook.
#[tauri::command]
pub fn workbook_list_queries(
    state: ManagerState<'_>,
    workbook_id: String,
) -> Result<Vec<WorkbookQuery>, AppError> {
    state.workbook_list_queries(&workbook_id)
}

/// Creates a workbook.
#[tauri::command]
pub fn workbook_create(state: ManagerState<'_>, name: String) -> Result<Workbook, AppError> {
    state.workbook_create(&name)
}

/// Renames a workbook.
#[tauri::command]
pub fn workbook_rename(
    state: ManagerState<'_>,
    workbook_id: String,
    name: String,
) -> Result<Workbook, AppError> {
    state.workbook_rename(&workbook_id, &name)
}

/// Deletes a workbook and cascades deletion of its saved queries.
#[tauri::command]
pub fn workbook_delete(state: ManagerState<'_>, workbook_id: String) -> Result<bool, AppError> {
    state.workbook_delete(&workbook_id)
}

/// Saves a new query in a workbook.
#[tauri::command]
pub fn workbook_save_query(
    state: ManagerState<'_>,
    workbook_id: String,
    title: String,
    sql: String,
) -> Result<WorkbookQuery, AppError> {
    state.workbook_save_query(&workbook_id, &title, &sql)
}

/// Updates a saved workbook query's title and/or SQL text.
#[tauri::command]
pub fn workbook_update_query(
    state: ManagerState<'_>,
    query_id: String,
    title: Option<String>,
    sql: Option<String>,
) -> Result<WorkbookQuery, AppError> {
    state.workbook_update_query(&query_id, title.as_deref(), sql.as_deref())
}

/// Deletes a saved workbook query.
#[tauri::command]
pub fn workbook_delete_query(
    state: ManagerState<'_>,
    query_id: String,
) -> Result<bool, AppError> {
    state.workbook_delete_query(&query_id)
}

/// Reorders saved queries within a workbook.
#[tauri::command]
pub fn workbook_reorder_queries(
    state: ManagerState<'_>,
    workbook_id: String,
    query_ids: Vec<String>,
) -> Result<(), AppError> {
    state.workbook_reorder_queries(&workbook_id, &query_ids)
}

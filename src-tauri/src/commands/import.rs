//! Table import and file preview commands.

use std::sync::Arc;

use tauri::ipc::Channel;
use tauri::State;

use crate::error::AppError;
use crate::models::{
    ExportFormat, ImportPreview, ImportProgress, ImportRequest, ImportResult,
};
use crate::state::ConnectionManager;

type ManagerState<'a> = State<'a, Arc<ConnectionManager>>;

/// Imports a CSV/JSON/JSONL file into a table. Progress is delivered through
/// `on_progress`; cancellation uses the existing `query_cancel(query_id)`.
#[tauri::command]
pub async fn table_import(
    state: ManagerState<'_>,
    request: ImportRequest,
    on_progress: Channel<ImportProgress>,
) -> Result<ImportResult, AppError> {
    let callback: crate::db::import::ImportProgressCallback =
        Arc::new(move |progress| {
            let _ = on_progress.send(progress);
        });
    state.import_table(request, Some(callback)).await
}

/// Reads detected headers/keys and the first ~20 rows of a source file without
/// loading the whole file into memory.
#[tauri::command]
pub async fn import_preview_file(
    source_path: String,
    format: ExportFormat,
    has_header: bool,
    delimiter: Option<String>,
    limit: Option<u32>,
) -> Result<ImportPreview, AppError> {
    crate::db::import::preview_file(source_path, format, has_header, delimiter, limit).await
}

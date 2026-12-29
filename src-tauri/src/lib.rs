// AppError is intentionally a structured, serializable IPC error with optional
// database context fields; it is not an internal hot-path error type.
#![allow(clippy::result_large_err)]

mod commands;
pub mod credentials;
pub mod history;
pub mod db;
pub mod error;
pub mod ipc;
pub mod models;
pub mod state;
pub mod util;

use std::sync::Arc;

use credentials::KeyringCredentialStore;
use state::ConnectionManager;
use tauri::Manager;

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let config_path = ConnectionManager::config_path_in(&config_dir);
            let credentials = Arc::new(KeyringCredentialStore::default());
            let manager = ConnectionManager::load(config_path, credentials)?;
            app.manage(Arc::new(manager));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::connection::list_connections,
            commands::connection::save_connection,
            commands::connection::delete_connection,
            commands::connection::test_connection,
            commands::connection::connect,
            commands::connection::disconnect,
            commands::query::query_execute,
            commands::query::query_cancel,
            commands::export::query_export,
            commands::history::history_list,
            commands::history::history_delete,
            commands::history::history_clear,
            commands::schema::schema_get_roots,
            commands::schema::schema_get_children,
            commands::schema::schema_get_columns,
            commands::schema::schema_get_relation_info,
            commands::update::execute_batch_update,
        ]);

    if let Err(error) = builder.run(tauri::generate_context!()) {
        eprintln!("dbloon failed to start: {error}");
        std::process::exit(1);
    }
}

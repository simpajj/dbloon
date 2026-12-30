// AppError is intentionally a structured, serializable IPC error with optional
// database context fields; it is not an internal hot-path error type.
#![allow(clippy::result_large_err)]

mod commands;
pub mod credentials;
pub mod db;
pub mod error;
pub mod history;
pub mod ipc;
mod menu;
pub mod models;
pub mod state;
pub mod util;
mod window_state;
pub mod workspace;

use std::sync::Arc;

use credentials::KeyringCredentialStore;
use state::ConnectionManager;
use tauri::{Manager, RunEvent, WindowEvent};

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let config_path = ConnectionManager::config_path_in(&config_dir);
            let credentials = Arc::new(KeyringCredentialStore::default());
            let manager = ConnectionManager::load(config_path, credentials)?;
            app.manage(Arc::new(manager));

            let window_state = Arc::new(window_state::WindowStateTracker::new(
                window_state::WindowStateTracker::state_path_in(&config_dir),
            ));
            app.manage(Arc::clone(&window_state));
            if let Some(window) = app.get_webview_window("main") {
                window_state.restore(&window);
            }

            let menu = menu::build_menu(app.handle())?;
            app.set_menu(menu)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            menu::handle_menu_event(app, event.id().as_ref());
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let Some(tracker) =
                window.try_state::<Arc<window_state::WindowStateTracker>>()
            {
                tracker.handle_window_event(window, event);
            }
            if matches!(event, WindowEvent::CloseRequested { .. }) {
                if let Some(manager) = window.try_state::<Arc<ConnectionManager>>() {
                    manager.shutdown();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::connection::list_connections,
            commands::connection::save_connection,
            commands::connection::delete_connection,
            commands::connection::test_connection,
            commands::connection::connect,
            commands::connection::disconnect,
            commands::connection::list_databases,
            commands::session::pg_list_sessions,
            commands::session::pg_cancel_backend,
            commands::session::pg_terminate_backend,
            commands::query::query_execute,
            commands::query::query_cancel,
            commands::local_results::result_snapshot_create,
            commands::local_results::result_snapshot_query,
            commands::local_results::result_snapshot_drop,
            commands::export::query_export,
            commands::import::table_import,
            commands::import::import_preview_file,
            commands::history::history_list,
            commands::history::history_delete,
            commands::history::history_clear,
            commands::schema::schema_get_roots,
            commands::schema::schema_get_children,
            commands::schema::schema_get_columns,
            commands::schema::schema_get_ddl,
            commands::schema::schema_get_relation_info,
            commands::schema::schema_get_foreign_keys,
            commands::update::execute_batch_update,
            commands::workspace::workspace_load_tabs,
            commands::workspace::workspace_save_tabs,
            commands::workspace::workbook_list,
            commands::workspace::workbook_list_queries,
            commands::workspace::workbook_create,
            commands::workspace::workbook_rename,
            commands::workspace::workbook_delete,
            commands::workspace::workbook_save_query,
            commands::workspace::workbook_update_query,
            commands::workspace::workbook_delete_query,
            commands::workspace::workbook_reorder_queries,
        ]);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("dbloon failed to start: {error}");
            std::process::exit(1);
        }
    };

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } => {
            if let Some(window) = app_handle.get_webview_window("main") {
                if let Some(tracker) =
                    app_handle.try_state::<Arc<window_state::WindowStateTracker>>()
                {
                    tracker.save(&window);
                }
            }
            if let Some(manager) = app_handle.try_state::<Arc<ConnectionManager>>() {
                manager.shutdown();
            }
        }
        RunEvent::Exit => {
            if let Some(manager) = app_handle.try_state::<Arc<ConnectionManager>>() {
                manager.shutdown();
            }
        }
        _ => {}
    });
}

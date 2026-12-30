//! Native macOS menu bar and menu action event bridge.

use serde::Serialize;
use tauri::menu::{AboutMetadata, Menu, MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Runtime};

/// Event emitted to the frontend when a custom menu item is selected.
pub const MENU_ACTION_EVENT: &str = "menu-action";

/// Actions represented by custom menu items. The serialized names match the
/// frontend `MenuAction` union in `src/utils/appActions.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MenuAction {
    NewTab,
    CloseTab,
    NewConnection,
    ExportResults,
    RunQuery,
    CancelQuery,
    ExplainQuery,
    FormatSql,
    CommitEdits,
    QuickSwitcher,
    ToggleSidebar,
}

impl MenuAction {
    pub const ALL: [Self; 11] = [
        Self::NewTab,
        Self::CloseTab,
        Self::NewConnection,
        Self::ExportResults,
        Self::RunQuery,
        Self::CancelQuery,
        Self::ExplainQuery,
        Self::FormatSql,
        Self::CommitEdits,
        Self::QuickSwitcher,
        Self::ToggleSidebar,
    ];

    pub fn id(self) -> &'static str {
        match self {
            Self::NewTab => "new-tab",
            Self::CloseTab => "close-tab",
            Self::NewConnection => "new-connection",
            Self::ExportResults => "export-results",
            Self::RunQuery => "run-query",
            Self::CancelQuery => "cancel-query",
            Self::ExplainQuery => "explain-query",
            Self::FormatSql => "format-sql",
            Self::CommitEdits => "commit-edits",
            Self::QuickSwitcher => "quick-switcher",
            Self::ToggleSidebar => "toggle-sidebar",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|action| action.id() == id)
    }
}

/// Builds the complete macOS menu bar. The first submenu is the application
/// menu; the remaining submenus are File, Edit, Query, and View.
pub fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let about = PredefinedMenuItem::about(
        app,
        Some("About dbloon"),
        Some(AboutMetadata {
            name: Some("dbloon".to_owned()),
            version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            ..Default::default()
        }),
    )?;
    let app_menu = SubmenuBuilder::new(app, "dbloon")
        .item(&about)
        .separator()
        .services()
        .separator()
        .hide_with_text("Hide dbloon")
        .hide_others()
        .show_all()
        .separator()
        .quit_with_text("Quit dbloon")
        .build()?;

    let new_tab = MenuItem::with_id(
        app,
        MenuAction::NewTab.id(),
        "New Tab",
        true,
        Some("CmdOrCtrl+T"),
    )?;
    let close_tab = MenuItem::with_id(
        app,
        MenuAction::CloseTab.id(),
        "Close Tab",
        true,
        Some("CmdOrCtrl+W"),
    )?;
    let new_connection = MenuItem::with_id(
        app,
        MenuAction::NewConnection.id(),
        "New Connection…",
        true,
        Some("CmdOrCtrl+N"),
    )?;
    let export_results = MenuItem::with_id(
        app,
        MenuAction::ExportResults.id(),
        "Export Results…",
        true,
        None::<&str>,
    )?;
    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&new_tab)
        .item(&close_tab)
        .separator()
        .item(&new_connection)
        .separator()
        .item(&export_results)
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let run_query = MenuItem::with_id(
        app,
        MenuAction::RunQuery.id(),
        "Run",
        true,
        Some("CmdOrCtrl+Enter"),
    )?;
    let cancel_query = MenuItem::with_id(
        app,
        MenuAction::CancelQuery.id(),
        "Cancel",
        true,
        Some("CmdOrCtrl+."),
    )?;
    let explain_query = MenuItem::with_id(
        app,
        MenuAction::ExplainQuery.id(),
        "Explain",
        true,
        Some("CmdOrCtrl+Shift+E"),
    )?;
    let format_sql = MenuItem::with_id(
        app,
        MenuAction::FormatSql.id(),
        "Format SQL",
        true,
        Some("CmdOrCtrl+Shift+F"),
    )?;
    let commit_edits = MenuItem::with_id(
        app,
        MenuAction::CommitEdits.id(),
        "Commit Staged Edits",
        true,
        Some("CmdOrCtrl+S"),
    )?;
    let query_menu = SubmenuBuilder::new(app, "Query")
        .item(&run_query)
        .item(&cancel_query)
        .separator()
        .item(&explain_query)
        .item(&format_sql)
        .separator()
        .item(&commit_edits)
        .build()?;

    let quick_switcher = MenuItem::with_id(
        app,
        MenuAction::QuickSwitcher.id(),
        "Quick Switcher",
        true,
        Some("CmdOrCtrl+K"),
    )?;
    let toggle_sidebar = MenuItem::with_id(
        app,
        MenuAction::ToggleSidebar.id(),
        "Toggle Sidebar",
        true,
        Some("CmdOrCtrl+B"),
    )?;
    let view_menu = SubmenuBuilder::new(app, "View")
        .item(&quick_switcher)
        .separator()
        .item(&toggle_sidebar)
        .build()?;

    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &query_menu, &view_menu])
        .build()
}

/// Emits the frontend action for a custom menu item id. Predefined items
/// (About, Hide, Quit, Edit commands) are handled natively by macOS and do not
/// pass through here.
pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(action) = MenuAction::from_id(id) else {
        return;
    };
    if let Err(error) = app.emit(MENU_ACTION_EVENT, action) {
        eprintln!(
            "dbloon: failed to emit menu action '{}': {error}",
            action.id()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_actions_round_trip_ids_and_serialize_as_kebab_case() {
        for action in MenuAction::ALL {
            assert_eq!(MenuAction::from_id(action.id()), Some(action));
            let serialized = serde_json::to_value(action).expect("serialize menu action");
            assert_eq!(
                serialized,
                serde_json::Value::String(action.id().to_owned())
            );
        }
    }

    #[test]
    fn unknown_menu_ids_are_ignored() {
        assert_eq!(MenuAction::from_id("about"), None);
        assert_eq!(MenuAction::from_id(""), None);
        assert_eq!(MenuAction::from_id("new-tab-extra"), None);
    }
}

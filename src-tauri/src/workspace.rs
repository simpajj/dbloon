//! Local workspace persistence backed by an app-private SQLite database.
//!
//! The database lives at `<app-config-dir>/workspace.db` — never inside a
//! user's target database. It stores query tab metadata (no result rows),
//! workspace tab order/active state, and connection-independent workbooks.

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use crate::error::AppError;
use crate::models::{Workbook, WorkbookQuery, WorkspaceTab};

pub const WORKSPACE_FILE_NAME: &str = "workspace.db";

const SCHEMA_SQL: &str = "
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspace_tabs (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    custom_title TEXT,
    sql TEXT NOT NULL,
    connection_id TEXT,
    database_name TEXT,
    workbook_id TEXT,
    workbook_query_id TEXT,
    sort_order INTEGER NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 0,
    cursor_offset INTEGER,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workbooks (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workbook_queries (
    id TEXT PRIMARY KEY NOT NULL,
    workbook_id TEXT NOT NULL REFERENCES workbooks(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    sql TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workbook_queries_workbook
    ON workbook_queries (workbook_id, sort_order ASC, id ASC);
";

pub struct WorkspaceStore {
    connection: Mutex<Connection>,
}

impl WorkspaceStore {
    /// Opens (or creates) the workspace database at `path`.
    pub fn open(path: &Path) -> Result<Self, AppError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|error| {
                    AppError::storage_failed(format!(
                        "Could not create app config directory '{}': {error}",
                        parent.display()
                    ))
                })?;
            }
        }
        let connection = Connection::open(path).map_err(|error| {
            AppError::storage_failed(format!(
                "Could not open workspace database '{}': {error}",
                path.display()
            ))
        })?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(workspace_error)?;
        connection
            .execute_batch(SCHEMA_SQL)
            .map_err(workspace_error)?;
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    /// Returns all saved workspace tabs ordered by `sort_order`.
    pub fn load_tabs(&self) -> Result<Vec<WorkspaceTab>, AppError> {
        let connection = self.lock()?;
        let mut statement = connection
            .prepare(
                "SELECT id, title, custom_title, sql, connection_id, database_name,
                        workbook_id, workbook_query_id, sort_order, is_active,
                        cursor_offset, updated_at
                 FROM workspace_tabs
                 ORDER BY sort_order ASC, id ASC",
            )
            .map_err(workspace_error)?;
        let rows = statement
            .query_map([], |row| {
                Ok(WorkspaceTab {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    custom_title: row.get(2)?,
                    sql: row.get(3)?,
                    connection_id: row.get(4)?,
                    database_name: row.get(5)?,
                    workbook_id: row.get(6)?,
                    workbook_query_id: row.get(7)?,
                    sort_order: u32_from_i64(row.get::<_, i64>(8)?),
                    is_active: row.get::<_, i64>(9)? != 0,
                    cursor_offset: row
                        .get::<_, Option<i64>>(10)?
                        .map(u32_from_i64),
                    updated_at: u64_from_i64(row.get::<_, i64>(11)?),
                })
            })
            .map_err(workspace_error)?;
        let mut tabs = Vec::new();
        for row in rows {
            tabs.push(row.map_err(workspace_error)?);
        }
        Ok(tabs)
    }

    /// Replaces the persisted workspace tabs and active tab atomically.
    ///
    /// `active_tab_id` marks the single active row when provided; otherwise
    /// each tab's `is_active` flag is preserved.
    pub fn save_tabs(
        &self,
        tabs: &[WorkspaceTab],
        active_tab_id: Option<&str>,
    ) -> Result<(), AppError> {
        let mut seen = HashSet::new();
        for tab in tabs {
            if tab.id.trim().is_empty() {
                return Err(AppError::invalid_request(
                    "Workspace tab id must not be empty.",
                ));
            }
            if !seen.insert(tab.id.as_str()) {
                return Err(AppError::invalid_request(format!(
                    "Duplicate workspace tab id '{}'.",
                    tab.id
                )));
            }
        }

        let now = system_time_millis();
        let mut connection = self.lock()?;
        let transaction = connection.transaction().map_err(workspace_error)?;
        transaction
            .execute("DELETE FROM workspace_tabs", [])
            .map_err(workspace_error)?;
        {
            let mut statement = transaction
                .prepare(
                    "INSERT INTO workspace_tabs (
                        id, title, custom_title, sql, connection_id, database_name,
                        workbook_id, workbook_query_id, sort_order, is_active,
                        cursor_offset, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                )
                .map_err(workspace_error)?;
            for tab in tabs {
                let is_active = match active_tab_id {
                    Some(active_id) => tab.id == active_id,
                    None => tab.is_active,
                };
                statement
                    .execute(params![
                        tab.id,
                        tab.title,
                        tab.custom_title,
                        tab.sql,
                        tab.connection_id,
                        tab.database_name,
                        tab.workbook_id,
                        tab.workbook_query_id,
                        i64::from(tab.sort_order),
                        if is_active { 1i64 } else { 0i64 },
                        tab.cursor_offset.map(i64::from),
                        to_i64(now),
                    ])
                    .map_err(workspace_error)?;
            }
        }
        transaction.commit().map_err(workspace_error)?;
        Ok(())
    }

    /// Lists workbooks ordered by name (case-insensitive).
    pub fn list_workbooks(&self) -> Result<Vec<Workbook>, AppError> {
        let connection = self.lock()?;
        let mut statement = connection
            .prepare(
                "SELECT id, name, created_at, updated_at
                 FROM workbooks
                 ORDER BY name COLLATE NOCASE ASC, id ASC",
            )
            .map_err(workspace_error)?;
        let rows = statement
            .query_map([], |row| {
                Ok(Workbook {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: u64_from_i64(row.get::<_, i64>(2)?),
                    updated_at: u64_from_i64(row.get::<_, i64>(3)?),
                })
            })
            .map_err(workspace_error)?;
        let mut workbooks = Vec::new();
        for row in rows {
            workbooks.push(row.map_err(workspace_error)?);
        }
        Ok(workbooks)
    }

    /// Creates a new workbook with a generated UUID.
    pub fn create_workbook(&self, name: &str) -> Result<Workbook, AppError> {
        let name = validate_required("Workbook name", name)?;
        let now = system_time_millis();
        let workbook = Workbook {
            id: Uuid::new_v4().to_string(),
            name,
            created_at: now,
            updated_at: now,
        };
        let connection = self.lock()?;
        connection
            .execute(
                "INSERT INTO workbooks (id, name, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    workbook.id,
                    workbook.name,
                    to_i64(workbook.created_at),
                    to_i64(workbook.updated_at),
                ],
            )
            .map_err(workspace_error)?;
        Ok(workbook)
    }

    /// Renames an existing workbook.
    pub fn rename_workbook(&self, workbook_id: &str, name: &str) -> Result<Workbook, AppError> {
        let name = validate_required("Workbook name", name)?;
        let now = system_time_millis();
        let connection = self.lock()?;
        let changed = connection
            .execute(
                "UPDATE workbooks SET name = ?1, updated_at = ?2 WHERE id = ?3",
                params![name, to_i64(now), workbook_id],
            )
            .map_err(workspace_error)?;
        if changed == 0 {
            return Err(AppError::invalid_request(format!(
                "Workbook '{workbook_id}' was not found."
            )));
        }
        load_workbook(&connection, workbook_id)
    }

    /// Deletes a workbook and cascades deletion of its saved queries.
    pub fn delete_workbook(&self, workbook_id: &str) -> Result<bool, AppError> {
        let mut connection = self.lock()?;
        let transaction = connection.transaction().map_err(workspace_error)?;
        // Delete children explicitly as well as relying on ON DELETE CASCADE,
        // so older SQLite builds without foreign_keys enforcement stay clean.
        transaction
            .execute(
                "DELETE FROM workbook_queries WHERE workbook_id = ?1",
                params![workbook_id],
            )
            .map_err(workspace_error)?;
        let changed = transaction
            .execute(
                "DELETE FROM workbooks WHERE id = ?1",
                params![workbook_id],
            )
            .map_err(workspace_error)?;
        transaction.commit().map_err(workspace_error)?;
        Ok(changed > 0)
    }

    /// Lists saved queries for one workbook in display order.
    pub fn list_queries(&self, workbook_id: &str) -> Result<Vec<WorkbookQuery>, AppError> {
        let connection = self.lock()?;
        let mut statement = connection
            .prepare(
                "SELECT id, workbook_id, title, sql, sort_order, updated_at
                 FROM workbook_queries
                 WHERE workbook_id = ?1
                 ORDER BY sort_order ASC, id ASC",
            )
            .map_err(workspace_error)?;
        let rows = statement
            .query_map(params![workbook_id], |row| {
                Ok(WorkbookQuery {
                    id: row.get(0)?,
                    workbook_id: row.get(1)?,
                    title: row.get(2)?,
                    sql: row.get(3)?,
                    sort_order: u32_from_i64(row.get::<_, i64>(4)?),
                    updated_at: u64_from_i64(row.get::<_, i64>(5)?),
                })
            })
            .map_err(workspace_error)?;
        let mut queries = Vec::new();
        for row in rows {
            queries.push(row.map_err(workspace_error)?);
        }
        Ok(queries)
    }

    /// Saves a new query in a workbook at the end of its order.
    pub fn save_query(
        &self,
        workbook_id: &str,
        title: &str,
        sql: &str,
    ) -> Result<WorkbookQuery, AppError> {
        let title = validate_required("Query title", title)?;
        let now = system_time_millis();
        let mut connection = self.lock()?;
        ensure_workbook_exists(&connection, workbook_id)?;
        let transaction = connection.transaction().map_err(workspace_error)?;
        let next_order: i64 = transaction
            .query_row(
                "SELECT COALESCE(MAX(sort_order) + 1, 0)
                 FROM workbook_queries
                 WHERE workbook_id = ?1",
                params![workbook_id],
                |row| row.get(0),
            )
            .map_err(workspace_error)?;
        let query = WorkbookQuery {
            id: Uuid::new_v4().to_string(),
            workbook_id: workbook_id.to_owned(),
            title,
            sql: sql.to_owned(),
            sort_order: u32_from_i64(next_order),
            updated_at: now,
        };
        transaction
            .execute(
                "INSERT INTO workbook_queries
                    (id, workbook_id, title, sql, sort_order, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    query.id,
                    query.workbook_id,
                    query.title,
                    query.sql,
                    i64::from(query.sort_order),
                    to_i64(query.updated_at),
                ],
            )
            .map_err(workspace_error)?;
        transaction
            .execute(
                "UPDATE workbooks SET updated_at = ?1 WHERE id = ?2",
                params![to_i64(now), workbook_id],
            )
            .map_err(workspace_error)?;
        transaction.commit().map_err(workspace_error)?;
        Ok(query)
    }

    /// Updates a saved query's title and/or SQL text.
    pub fn update_query(
        &self,
        query_id: &str,
        title: Option<&str>,
        sql: Option<&str>,
    ) -> Result<WorkbookQuery, AppError> {
        let title = match title {
            Some(title) => Some(validate_required("Query title", title)?),
            None => None,
        };
        if title.is_none() && sql.is_none() {
            return Err(AppError::invalid_request(
                "At least one of title or sql must be provided.",
            ));
        }
        let now = system_time_millis();
        let connection = self.lock()?;
        let existing = load_query(&connection, query_id)?.ok_or_else(|| {
            AppError::invalid_request(format!("Workbook query '{query_id}' was not found."))
        })?;
        let next_title = title.unwrap_or(existing.title);
        let next_sql = sql.map(ToOwned::to_owned).unwrap_or(existing.sql);
        connection
            .execute(
                "UPDATE workbook_queries
                 SET title = ?1, sql = ?2, updated_at = ?3
                 WHERE id = ?4",
                params![next_title, next_sql, to_i64(now), query_id],
            )
            .map_err(workspace_error)?;
        connection
            .execute(
                "UPDATE workbooks SET updated_at = ?1 WHERE id = ?2",
                params![to_i64(now), existing.workbook_id],
            )
            .map_err(workspace_error)?;
        load_query(&connection, query_id)?.ok_or_else(|| {
            AppError::invalid_request(format!("Workbook query '{query_id}' was not found."))
        })
    }

    /// Deletes a saved query. Returns whether a row was removed.
    pub fn delete_query(&self, query_id: &str) -> Result<bool, AppError> {
        let connection = self.lock()?;
        let changed = connection
            .execute(
                "DELETE FROM workbook_queries WHERE id = ?1",
                params![query_id],
            )
            .map_err(workspace_error)?;
        Ok(changed > 0)
    }

    /// Reorders all provided query ids within a workbook.
    pub fn reorder_queries(
        &self,
        workbook_id: &str,
        query_ids: &[String],
    ) -> Result<(), AppError> {
        let mut connection = self.lock()?;
        ensure_workbook_exists(&connection, workbook_id)?;
        let transaction = connection.transaction().map_err(workspace_error)?;
        {
            let mut statement = transaction
                .prepare(
                    "UPDATE workbook_queries
                     SET sort_order = ?1
                     WHERE id = ?2 AND workbook_id = ?3",
                )
                .map_err(workspace_error)?;
            for (index, query_id) in query_ids.iter().enumerate() {
                let changed = statement
                    .execute(params![index as i64, query_id, workbook_id])
                    .map_err(workspace_error)?;
                if changed == 0 {
                    return Err(AppError::invalid_request(format!(
                        "Workbook query '{query_id}' was not found in workbook '{workbook_id}'."
                    )));
                }
            }
        }
        transaction.commit().map_err(workspace_error)?;
        Ok(())
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, AppError> {
        self.connection
            .lock()
            .map_err(|_| AppError::internal("The workspace database lock was poisoned."))
    }
}

fn load_workbook(connection: &Connection, workbook_id: &str) -> Result<Workbook, AppError> {
    connection
        .query_row(
            "SELECT id, name, created_at, updated_at FROM workbooks WHERE id = ?1",
            params![workbook_id],
            |row| {
                Ok(Workbook {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: u64_from_i64(row.get::<_, i64>(2)?),
                    updated_at: u64_from_i64(row.get::<_, i64>(3)?),
                })
            },
        )
        .optional()
        .map_err(workspace_error)?
        .ok_or_else(|| {
            AppError::invalid_request(format!("Workbook '{workbook_id}' was not found."))
        })
}

fn load_query(connection: &Connection, query_id: &str) -> Result<Option<WorkbookQuery>, AppError> {
    connection
        .query_row(
            "SELECT id, workbook_id, title, sql, sort_order, updated_at
             FROM workbook_queries
             WHERE id = ?1",
            params![query_id],
            |row| {
                Ok(WorkbookQuery {
                    id: row.get(0)?,
                    workbook_id: row.get(1)?,
                    title: row.get(2)?,
                    sql: row.get(3)?,
                    sort_order: u32_from_i64(row.get::<_, i64>(4)?),
                    updated_at: u64_from_i64(row.get::<_, i64>(5)?),
                })
            },
        )
        .optional()
        .map_err(workspace_error)
}

fn ensure_workbook_exists(connection: &Connection, workbook_id: &str) -> Result<(), AppError> {
    let exists: Option<i64> = connection
        .query_row(
            "SELECT 1 FROM workbooks WHERE id = ?1",
            params![workbook_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(workspace_error)?;
    if exists.is_none() {
        return Err(AppError::invalid_request(format!(
            "Workbook '{workbook_id}' was not found."
        )));
    }
    Ok(())
}

fn validate_required(label: &str, value: &str) -> Result<String, AppError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_request(format!(
            "{label} must not be empty."
        )));
    }
    Ok(trimmed.to_owned())
}

fn workspace_error(error: rusqlite::Error) -> AppError {
    AppError::storage_failed(format!("Workspace database error: {error}"))
}

fn system_time_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn u64_from_i64(value: i64) -> u64 {
    u64::try_from(value).unwrap_or(0)
}

fn u32_from_i64(value: i64) -> u32 {
    u32::try_from(value.max(0)).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tab(id: &str, title: &str, order: u32, active: bool) -> WorkspaceTab {
        WorkspaceTab {
            id: id.to_owned(),
            title: title.to_owned(),
            custom_title: None,
            sql: format!("SELECT '{id}'"),
            connection_id: Some("conn-1".to_owned()),
            database_name: Some("app".to_owned()),
            workbook_id: None,
            workbook_query_id: None,
            sort_order: order,
            is_active: active,
            cursor_offset: Some(4),
            updated_at: 0,
        }
    }

    #[test]
    fn saves_loads_and_orders_workspace_tabs() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(WORKSPACE_FILE_NAME);
        let store = WorkspaceStore::open(&path).expect("open workspace");

        let first = tab("tab-b", "Query 2", 2, false);
        let second = WorkspaceTab {
            custom_title: Some("Orders".to_owned()),
            database_name: Some("analytics".to_owned()),
            workbook_id: Some("wb-1".to_owned()),
            workbook_query_id: Some("wq-1".to_owned()),
            ..tab("tab-a", "Query 1", 1, true)
        };
        let third = tab("tab-c", "Query 3", 3, false);
        store
            .save_tabs(&[first.clone(), second.clone(), third.clone()], Some("tab-b"))
            .expect("save tabs");

        let loaded = store.load_tabs().expect("load tabs");
        assert_eq!(
            loaded.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(),
            vec!["tab-a", "tab-b", "tab-c"],
            "ordered by sort_order"
        );
        assert!(!loaded[0].is_active);
        assert!(loaded[1].is_active, "active_tab_id overrides flags");
        assert!(!loaded[2].is_active);
        assert_eq!(loaded[0].custom_title.as_deref(), Some("Orders"));
        assert_eq!(loaded[0].database_name.as_deref(), Some("analytics"));
        assert_eq!(loaded[0].workbook_id.as_deref(), Some("wb-1"));
        assert_eq!(loaded[0].workbook_query_id.as_deref(), Some("wq-1"));
        assert_eq!(loaded[0].cursor_offset, Some(4));
        assert!(loaded[0].updated_at > 0);

        // Saving again replaces the previous workspace atomically.
        store
            .save_tabs(&[tab("tab-z", "Solo", 0, true)], None)
            .expect("replace tabs");
        let loaded = store.load_tabs().expect("load replaced");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "tab-z");
        assert!(loaded[0].is_active);

        // Reopen to verify persistence on disk.
        drop(store);
        let reopened = WorkspaceStore::open(&path).expect("reopen workspace");
        assert_eq!(reopened.load_tabs().expect("load after reopen").len(), 1);
    }

    #[test]
    fn workbook_crud_query_reorder_and_cascade_delete() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(WORKSPACE_FILE_NAME);
        let store = WorkspaceStore::open(&path).expect("open workspace");

        let alpha = store.create_workbook("Alpha").expect("create alpha");
        let beta = store.create_workbook("  Beta  ").expect("create beta");
        assert_eq!(beta.name, "Beta");
        assert!(store.create_workbook("   ").is_err());

        let renamed = store.rename_workbook(&alpha.id, "Alpha Renamed").expect("rename");
        assert_eq!(renamed.name, "Alpha Renamed");
        assert_eq!(store.list_workbooks().expect("list").len(), 2);

        let q1 = store
            .save_query(&alpha.id, "Users", "SELECT * FROM users")
            .expect("save q1");
        let q2 = store
            .save_query(&alpha.id, "Orders", "SELECT * FROM orders")
            .expect("save q2");
        assert_eq!(q1.sort_order, 0);
        assert_eq!(q2.sort_order, 1);

        let updated = store
            .update_query(&q1.id, None, Some("SELECT id FROM users"))
            .expect("update sql");
        assert_eq!(updated.sql, "SELECT id FROM users");
        assert_eq!(updated.title, "Users");
        let renamed_q = store
            .update_query(&q2.id, Some("Recent Orders"), None)
            .expect("update title");
        assert_eq!(renamed_q.title, "Recent Orders");

        store
            .reorder_queries(&alpha.id, &[q2.id.clone(), q1.id.clone()])
            .expect("reorder");
        let listed = store.list_queries(&alpha.id).expect("list queries");
        assert_eq!(
            listed.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(),
            vec![q2.id.as_str(), q1.id.as_str()]
        );
        assert_eq!(listed[0].title, "Recent Orders");
        assert!(store
            .reorder_queries(&alpha.id, &[q1.id.clone(), "missing".to_owned()])
            .is_err());

        assert!(store.delete_query(&q1.id).expect("delete q1"));
        assert!(!store.delete_query(&q1.id).expect("delete q1 again"));
        assert_eq!(store.list_queries(&alpha.id).expect("remaining").len(), 1);

        // Deleting a workbook cascades to all of its remaining saved queries.
        assert!(store.delete_workbook(&alpha.id).expect("delete workbook"));
        assert!(!store.delete_workbook(&alpha.id).expect("delete again"));
        assert!(store.list_queries(&alpha.id).expect("queries after delete").is_empty());
        let remaining_workbooks = store.list_workbooks().expect("workbooks");
        assert_eq!(remaining_workbooks.len(), 1);
        assert_eq!(remaining_workbooks[0].id, beta.id);
    }
}

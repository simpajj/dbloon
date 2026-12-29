//! Local query history backed by an app-private SQLite database.
//!
//! The database lives at `<app-config-dir>/history.db` — never inside a user's
//! target database. Entries are capped and pruned oldest-first on insert.

use std::fs;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, params_from_iter, Connection};

use crate::error::AppError;
use crate::models::{DbDriver, HistoryStatus, QueryHistoryEntry};

pub const HISTORY_FILE_NAME: &str = "history.db";
pub const MAX_HISTORY_ENTRIES: usize = 5_000;
pub const MAX_STORED_SQL_BYTES: usize = 100_000;
pub const DEFAULT_HISTORY_LIST_LIMIT: u32 = 200;
pub const MAX_HISTORY_LIST_LIMIT: u32 = MAX_HISTORY_ENTRIES as u32;
const MAX_ERROR_MESSAGE_BYTES: usize = 8_000;
const SQL_TRUNCATION_SUFFIX: &str = "\n-- [sql truncated]";
const ERROR_TRUNCATION_SUFFIX: &str = "…";

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS query_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id TEXT NOT NULL,
    connection_name TEXT NOT NULL,
    driver TEXT NOT NULL CHECK (driver IN ('postgres', 'sqlite')),
    sql TEXT NOT NULL,
    executed_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    rows_returned INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('success', 'canceled', 'failed', 'truncated')),
    error_message TEXT
);
CREATE INDEX IF NOT EXISTS idx_query_history_executed_at
    ON query_history (executed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_query_history_connection
    ON query_history (connection_id, executed_at DESC, id DESC);
";

/// Source data for inserting one history record.
#[derive(Debug, Clone, Copy)]
pub struct NewHistoryEntry<'a> {
    pub connection_id: &'a str,
    pub connection_name: &'a str,
    pub driver: DbDriver,
    pub sql: &'a str,
    pub duration_ms: u64,
    pub rows_returned: u64,
    pub status: HistoryStatus,
    pub error_message: Option<&'a str>,
}

struct HistoryStoreInner {
    connection: Mutex<Connection>,
    max_entries: usize,
}

pub struct HistoryStore {
    inner: HistoryStoreInner,
}

impl HistoryStore {
    /// Opens (or creates) the history database at `path`.
    pub fn open(path: &Path) -> Result<Self, AppError> {
        Self::open_with_limit(path, MAX_HISTORY_ENTRIES)
    }

    /// Opens the history database with a custom retention cap (used by tests).
    pub fn open_with_limit(path: &Path, max_entries: usize) -> Result<Self, AppError> {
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
                "Could not open query history database '{}': {error}",
                path.display()
            ))
        })?;
        connection
            .busy_timeout(std::time::Duration::from_secs(5))
            .map_err(history_error)?;
        connection.execute_batch(SCHEMA_SQL).map_err(history_error)?;
        Ok(Self {
            inner: HistoryStoreInner {
                connection: Mutex::new(connection),
                max_entries,
            },
        })
    }

    /// Records a query execution and prunes the oldest rows beyond the cap.
    pub fn record(&self, entry: &NewHistoryEntry<'_>) -> Result<(), AppError> {
        let stored_sql =
            truncate_utf8(entry.sql, MAX_STORED_SQL_BYTES, SQL_TRUNCATION_SUFFIX);
        let stored_error = entry
            .error_message
            .map(|message| truncate_utf8(message, MAX_ERROR_MESSAGE_BYTES, ERROR_TRUNCATION_SUFFIX));
        let executed_at = system_time_millis();
        let connection = self.lock()?;
        connection
            .execute(
                "INSERT INTO query_history (
                    connection_id,
                    connection_name,
                    driver,
                    sql,
                    executed_at,
                    duration_ms,
                    rows_returned,
                    status,
                    error_message
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    entry.connection_id,
                    entry.connection_name,
                    driver_str(entry.driver),
                    stored_sql,
                    to_i64(executed_at),
                    to_i64(entry.duration_ms),
                    to_i64(entry.rows_returned),
                    status_str(entry.status),
                    stored_error,
                ],
            )
            .map_err(history_error)?;

        let max_entries = i64::try_from(self.inner.max_entries).unwrap_or(i64::MAX);
        connection
            .execute(
                "DELETE FROM query_history
                 WHERE id IN (
                     SELECT id FROM query_history
                     ORDER BY executed_at DESC, id DESC
                     LIMIT -1 OFFSET ?1
                 )",
                params![max_entries],
            )
            .map_err(history_error)?;
        Ok(())
    }

    /// Lists history entries newest-first, optionally filtered by substring
    /// search and/or connection id.
    pub fn list(
        &self,
        search: Option<&str>,
        connection_id: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<QueryHistoryEntry>, AppError> {
        let mut query = String::from(
            "SELECT id, connection_id, connection_name, driver, sql, executed_at, \
             duration_ms, rows_returned, status, error_message \
             FROM query_history",
        );
        let mut clauses: Vec<String> = Vec::new();
        let mut values: Vec<rusqlite::types::Value> = Vec::new();

        if let Some(search) = search.map(str::trim).filter(|term| !term.is_empty()) {
            let pattern = format!("%{}%", escape_like(search));
            values.push(rusqlite::types::Value::Text(pattern));
            let index = values.len();
            clauses.push(format!(
                "(sql LIKE ?{index} ESCAPE '\\' OR connection_name LIKE ?{index} ESCAPE '\\')"
            ));
        }
        if let Some(connection_id) = connection_id
            .map(str::trim)
            .filter(|term| !term.is_empty())
        {
            values.push(rusqlite::types::Value::Text(connection_id.to_owned()));
            clauses.push(format!("connection_id = ?{}", values.len()));
        }
        if !clauses.is_empty() {
            query.push_str(" WHERE ");
            query.push_str(&clauses.join(" AND "));
        }
        let effective_limit = limit
            .unwrap_or(DEFAULT_HISTORY_LIST_LIMIT)
            .clamp(1, MAX_HISTORY_LIST_LIMIT);
        query.push_str(" ORDER BY executed_at DESC, id DESC LIMIT ?");
        values.push(rusqlite::types::Value::Integer(i64::from(effective_limit)));

        let connection = self.lock()?;
        let mut statement = connection.prepare(&query).map_err(history_error)?;
        let rows = statement
            .query_map(params_from_iter(values.iter()), |row| {
                Ok(StoredHistoryRow {
                    id: row.get(0)?,
                    connection_id: row.get(1)?,
                    connection_name: row.get(2)?,
                    driver: row.get(3)?,
                    sql: row.get(4)?,
                    executed_at: row.get(5)?,
                    duration_ms: row.get(6)?,
                    rows_returned: row.get(7)?,
                    status: row.get(8)?,
                    error_message: row.get(9)?,
                })
            })
            .map_err(history_error)?;
        let mut entries = Vec::new();
        for row in rows {
            let stored = row.map_err(history_error)?;
            entries.push(stored.into_entry()?);
        }
        Ok(entries)
    }

    /// Deletes one entry. Returns whether a row was removed.
    pub fn delete(&self, id: i64) -> Result<bool, AppError> {
        let connection = self.lock()?;
        let changed = connection
            .execute("DELETE FROM query_history WHERE id = ?1", params![id])
            .map_err(history_error)?;
        Ok(changed > 0)
    }

    /// Clears all entries, or only entries for one connection. Returns the
    /// number of deleted rows.
    pub fn clear(&self, connection_id: Option<&str>) -> Result<u64, AppError> {
        let connection = self.lock()?;
        let changed = if let Some(connection_id) = connection_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            connection
                .execute(
                    "DELETE FROM query_history WHERE connection_id = ?1",
                    params![connection_id],
                )
                .map_err(history_error)?
        } else {
            connection
                .execute("DELETE FROM query_history", [])
                .map_err(history_error)?
        };
        Ok(u64::try_from(changed).unwrap_or(0))
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, AppError> {
        self.inner
            .connection
            .lock()
            .map_err(|_| AppError::internal("The query history lock was poisoned."))
    }
}

struct StoredHistoryRow {
    id: i64,
    connection_id: String,
    connection_name: String,
    driver: String,
    sql: String,
    executed_at: i64,
    duration_ms: i64,
    rows_returned: i64,
    status: String,
    error_message: Option<String>,
}

impl StoredHistoryRow {
    fn into_entry(self) -> Result<QueryHistoryEntry, AppError> {
        let driver = parse_driver(&self.driver)?;
        let status = parse_status(&self.status)?;
        Ok(QueryHistoryEntry {
            id: self.id,
            connection_id: self.connection_id,
            connection_name: self.connection_name,
            driver,
            sql: self.sql,
            executed_at: u64::try_from(self.executed_at).unwrap_or(0),
            duration_ms: u64::try_from(self.duration_ms).unwrap_or(0),
            rows_returned: u64::try_from(self.rows_returned).unwrap_or(0),
            status,
            error_message: self.error_message,
        })
    }
}

fn history_error(error: rusqlite::Error) -> AppError {
    AppError::storage_failed(format!("Query history database error: {error}"))
}

fn driver_str(driver: DbDriver) -> &'static str {
    match driver {
        DbDriver::Postgres => "postgres",
        DbDriver::Sqlite => "sqlite",
    }
}

fn parse_driver(value: &str) -> Result<DbDriver, AppError> {
    match value {
        "postgres" => Ok(DbDriver::Postgres),
        "sqlite" => Ok(DbDriver::Sqlite),
        other => Err(AppError::storage_failed(format!(
            "Query history contains unknown driver '{other}'."
        ))),
    }
}

fn status_str(status: HistoryStatus) -> &'static str {
    match status {
        HistoryStatus::Success => "success",
        HistoryStatus::Canceled => "canceled",
        HistoryStatus::Failed => "failed",
        HistoryStatus::Truncated => "truncated",
    }
}

fn parse_status(value: &str) -> Result<HistoryStatus, AppError> {
    match value {
        "success" => Ok(HistoryStatus::Success),
        "canceled" => Ok(HistoryStatus::Canceled),
        "failed" => Ok(HistoryStatus::Failed),
        "truncated" => Ok(HistoryStatus::Truncated),
        other => Err(AppError::storage_failed(format!(
            "Query history contains unknown status '{other}'."
        ))),
    }
}

fn escape_like(term: &str) -> String {
    let mut escaped = String::with_capacity(term.len());
    for character in term.chars() {
        match character {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(character);
            }
            _ => escaped.push(character),
        }
    }
    escaped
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

/// Truncates a string to at most `max_bytes` UTF-8 bytes (including suffix).
fn truncate_utf8(value: &str, max_bytes: usize, suffix: &str) -> String {
    if value.len() <= max_bytes {
        return value.to_owned();
    }
    let suffix = if suffix.len() >= max_bytes { "" } else { suffix };
    let content_limit = max_bytes.saturating_sub(suffix.len());
    let mut end = content_limit.min(value.len());
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    let mut truncated = String::with_capacity(end + suffix.len());
    truncated.push_str(&value[..end]);
    truncated.push_str(suffix);
    truncated
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::DbDriver;

    fn entry<'a>(
        connection_id: &'a str,
        connection_name: &'a str,
        sql: &'a str,
        status: HistoryStatus,
        error_message: Option<&'a str>,
    ) -> NewHistoryEntry<'a> {
        NewHistoryEntry {
            connection_id,
            connection_name,
            driver: DbDriver::Sqlite,
            sql,
            duration_ms: 12,
            rows_returned: 3,
            status,
            error_message,
        }
    }

    #[test]
    fn inserts_lists_searches_filters_and_orders_newest_first() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(HISTORY_FILE_NAME);
        let store = HistoryStore::open(&path).expect("open history");

        store
            .record(&entry(
                "conn-a",
                "Alpha DB",
                "SELECT * FROM users",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        store
            .record(&entry(
                "conn-b",
                "Beta DB",
                "SELECT 100% + 1",
                HistoryStatus::Failed,
                Some("syntax error near 100%"),
            ))
            .expect("record");
        store
            .record(&entry(
                "conn-a",
                "Alpha DB",
                "SELECT * FROM orders",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");

        let all = store.list(None, None, None).expect("list all");
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].sql, "SELECT * FROM orders");
        assert_eq!(all[1].connection_id, "conn-b");
        assert_eq!(all[2].sql, "SELECT * FROM users");
        assert_eq!(all[1].status, HistoryStatus::Failed);
        assert_eq!(all[1].error_message.as_deref(), Some("syntax error near 100%"));
        assert_eq!(all[0].driver, DbDriver::Sqlite);
        assert_eq!(all[0].duration_ms, 12);
        assert_eq!(all[0].rows_returned, 3);
        assert!(all[0].executed_at > 0);

        let by_search = store.list(Some("orders"), None, None).expect("search");
        assert_eq!(by_search.len(), 1);
        assert_eq!(by_search[0].connection_id, "conn-a");

        // LIKE wildcards in the search term are treated literally.
        let literal_percent = store.list(Some("100%"), None, None).expect("search %");
        assert_eq!(literal_percent.len(), 1);
        assert_eq!(literal_percent[0].connection_id, "conn-b");

        let by_connection = store
            .list(None, Some("conn-a"), None)
            .expect("filter connection");
        assert_eq!(by_connection.len(), 2);
        assert!(by_connection
            .iter()
            .all(|item| item.connection_id == "conn-a"));

        let limited = store.list(None, None, Some(1)).expect("limit");
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].sql, "SELECT * FROM orders");
    }

    #[test]
    fn prunes_oldest_entries_on_insert() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(HISTORY_FILE_NAME);
        let store = HistoryStore::open_with_limit(&path, 3).expect("open history");

        for index in 1..=5 {
            store
                .record(&entry(
                    "conn-a",
                    "Alpha DB",
                    &format!("SELECT {index}"),
                    HistoryStatus::Success,
                    None,
                ))
                .expect("record");
        }

        let entries = store.list(None, None, None).expect("list");
        assert_eq!(entries.len(), 3);
        let sqls: Vec<&str> = entries.iter().map(|item| item.sql.as_str()).collect();
        assert_eq!(sqls, vec!["SELECT 5", "SELECT 4", "SELECT 3"]);
    }

    #[test]
    fn deletes_and_clears_entries() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(HISTORY_FILE_NAME);
        let store = HistoryStore::open(&path).expect("open history");
        store
            .record(&entry(
                "conn-a",
                "Alpha DB",
                "SELECT 1",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        store
            .record(&entry(
                "conn-b",
                "Beta DB",
                "SELECT 2",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        let entries = store.list(None, None, None).expect("list");
        let id = entries[0].id;

        assert!(store.delete(id).expect("delete"));
        assert!(!store.delete(id).expect("delete missing"));
        assert_eq!(store.list(None, None, None).expect("list").len(), 1);

        store
            .record(&entry(
                "conn-a",
                "Alpha DB",
                "SELECT 3",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        assert_eq!(store.clear(Some("conn-a")).expect("clear connection"), 2);
        assert!(store.list(None, None, None).expect("list").is_empty());

        store
            .record(&entry(
                "conn-a",
                "Alpha DB",
                "SELECT 4",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        store
            .record(&entry(
                "conn-b",
                "Beta DB",
                "SELECT 5",
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        assert_eq!(store.clear(None).expect("clear all"), 2);
        assert!(store.list(None, None, None).expect("list").is_empty());
    }

    #[test]
    fn truncates_extremely_large_sql() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join(HISTORY_FILE_NAME);
        let store = HistoryStore::open(&path).expect("open history");
        let huge_sql = format!("SELECT '{}'", "x".repeat(MAX_STORED_SQL_BYTES + 50_000));
        store
            .record(&entry(
                "conn-a",
                "Alpha DB",
                &huge_sql,
                HistoryStatus::Success,
                None,
            ))
            .expect("record");
        let entries = store.list(None, None, None).expect("list");
        assert_eq!(entries.len(), 1);
        assert!(entries[0].sql.len() <= MAX_STORED_SQL_BYTES);
        assert!(entries[0].sql.ends_with(SQL_TRUNCATION_SUFFIX));
        assert_ne!(entries[0].sql, huge_sql);
    }
}

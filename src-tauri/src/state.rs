//! Connection manager and live session registry.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rusqlite::types::Value as SqliteValue;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::credentials::CredentialStore;
use crate::db::cancel::{ActiveQuery, CancelFlag, CancelHandle};
use crate::db::export::{temporary_export_path, TempExportGuard};
use crate::db::postgres::connect::{open_postgres, probe_postgres};
use crate::db::postgres::ssh::SshTunnel;
use crate::db::schema::{NodeKey, NodeRegistry};
use crate::db::sqlite::connect::{open_sqlite, probe_sqlite};
use crate::db::sqlite::query::map_sqlite_error;
use crate::db::sqlite::value::decode_row;
use crate::db::{ActiveConnection, DriverOutcome, PostgresSession, SqliteSession};
use crate::error::{AppError, ErrorCode};
use crate::history::{HistoryStore, NewHistoryEntry, HISTORY_FILE_NAME};
use crate::models::query::{
    LocalQueryResult, QueryEvent, QueryId, QueryRequest, QueryStats, DEFAULT_ROW_CAP,
    MAX_ROW_CAP,
};
use crate::models::{
    BatchUpdateRequest, BatchUpdateResult, CellValue, ColumnMeta, ConnectionConfig,
    ConnectionId, ConnectionInfo, ConnectionTestResult, DbDriver, ExportFormat,
    ForeignKeyMeta, HistoryStatus, ImportRequest, ImportResult, PgSessionInfo,
    QueryExportResult, QueryHistoryEntry, RelationInfo, SchemaNode, SshAuthMethod, Workbook,
    WorkbookQuery, WorkspaceTab,
};
use crate::util::encoding::base64_decode;
use crate::util::sql::{leading_keyword, split_statements};
use crate::workspace::{WorkspaceStore, WORKSPACE_FILE_NAME};

const CONNECTIONS_FILE_VERSION: u32 = 1;
const CONNECTIONS_FILE_NAME: &str = "connections.json";
/// Upper bound for a user query/execution to wait behind a brief in-flight
/// schema operation before surfacing `connectionBusy`.
const SCHEMA_WAIT_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum number of in-memory result snapshots retained in the backend. Older
/// snapshots are evicted when this bound is exceeded.
pub const MAX_LOCAL_RESULT_SNAPSHOTS: usize = 16;

#[derive(Debug, Serialize, Deserialize)]
struct ConnectionFile {
    version: u32,
    connections: Vec<ConnectionConfig>,
}

/// Live PostgreSQL sessions are keyed by `(connection_id, database_name)`
/// because PostgreSQL binds a connection to one database at connect time.
/// SQLite connections use the single key `(connection_id, "main")`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SessionKey {
    connection_id: ConnectionId,
    database: String,
}

struct ManagedSshTunnel {
    tunnel: Arc<SshTunnel>,
    fingerprint: String,
}

struct ActiveSession {
    info: ConnectionInfo,
    connection: ActiveConnection,
    busy_query: Mutex<Option<QueryId>>,
    /// Serializes schema operations on this session and lets execution wait
    /// briefly for an in-flight schema lookup instead of failing immediately.
    schema_lock: Arc<tokio::sync::Mutex<()>>,
    node_registry: Mutex<NodeRegistry>,
    healthy: AtomicBool,
}

impl ActiveSession {
    fn new(info: ConnectionInfo, connection: ActiveConnection) -> Self {
        Self {
            info,
            connection,
            busy_query: Mutex::new(None),
            schema_lock: Arc::new(tokio::sync::Mutex::new(())),
            node_registry: Mutex::new(NodeRegistry::default()),
            healthy: AtomicBool::new(true),
        }
    }
}

/// A query that has been accepted and started. Events arrive through
/// `receiver`; `driver` owns the RAII cleanup guard and emits the terminal
/// event before finishing.
pub struct RunningQuery {
    pub query_id: QueryId,
    pub receiver: mpsc::Receiver<QueryEvent>,
    pub driver: JoinHandle<()>,
}

/// Removes the active-query registry entry and clears the session's busy slot
/// on every exit path, including errors, cancellation, panic unwinding, and a
/// dropped event channel.
struct ActiveQueryGuard {
    registry: Arc<Mutex<HashMap<QueryId, ActiveQuery>>>,
    session: Arc<ActiveSession>,
    query_id: QueryId,
}

impl Drop for ActiveQueryGuard {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.registry.lock() {
            registry.remove(&self.query_id);
        }
        if let Ok(mut busy) = self.session.busy_query.lock() {
            if busy.as_deref() == Some(self.query_id.as_str()) {
                *busy = None;
            }
        }
    }
}

/// Claims the connection's single in-flight execution slot for a batch update
/// and clears it on every exit path.
struct BusySlotGuard {
    session: Arc<ActiveSession>,
    slot_id: String,
}

impl Drop for BusySlotGuard {
    fn drop(&mut self) {
        if let Ok(mut busy) = self.session.busy_query.lock() {
            if busy.as_deref() == Some(self.slot_id.as_str()) {
                *busy = None;
            }
        }
    }
}

fn connection_display_name(session: &ActiveSession) -> &str {
    let name = session.info.name.trim();
    if name.is_empty() {
        &session.info.connection_id
    } else {
        name
    }
}

fn connection_busy_error(session: &ActiveSession, detail: &str) -> AppError {
    AppError::connection_busy(format!(
        "Connection '{}' {detail}",
        connection_display_name(session)
    ))
}

fn connection_unhealthy_error(session: &ActiveSession, action: &str) -> AppError {
    AppError::connection_failed(format!(
        "Connection '{}' is in an unhealthy state; disconnect and reconnect before {action}.",
        connection_display_name(session)
    ))
}

fn ensure_no_user_query(session: &Arc<ActiveSession>) -> Result<(), AppError> {
    let busy = lock(&session.busy_query, "connection query slot")?;
    if busy.is_some() {
        return Err(connection_busy_error(
            session,
            "already has an in-flight query.",
        ));
    }
    Ok(())
}

async fn acquire_busy_slot(
    session: &Arc<ActiveSession>,
    slot_id: &str,
) -> Result<BusySlotGuard, AppError> {
    if !session.healthy.load(Ordering::SeqCst) {
        return Err(connection_unhealthy_error(session, "updating"));
    }
    ensure_no_user_query(session)?;
    let schema_guard = match tokio::time::timeout(
        SCHEMA_WAIT_TIMEOUT,
        Arc::clone(&session.schema_lock).lock_owned(),
    )
    .await
    {
        Ok(guard) => guard,
        Err(_) => {
            return Err(connection_busy_error(
                session,
                "is busy with a schema operation; try again.",
            ))
        }
    };
    {
        let mut busy = lock(&session.busy_query, "connection query slot")?;
        if busy.is_some() {
            return Err(connection_busy_error(
                session,
                "already has an in-flight query or update.",
            ));
        }
        *busy = Some(slot_id.to_owned());
    }
    drop(schema_guard);
    Ok(BusySlotGuard {
        session: Arc::clone(session),
        slot_id: slot_id.to_owned(),
    })
}

async fn acquire_schema_op(
    session: &Arc<ActiveSession>,
) -> Result<tokio::sync::OwnedMutexGuard<()>, AppError> {
    if !session.healthy.load(Ordering::SeqCst) {
        return Err(connection_unhealthy_error(session, "inspecting schema"));
    }
    ensure_no_user_query(session)?;

    let guard = Arc::clone(&session.schema_lock).lock_owned().await;
    if !session.healthy.load(Ordering::SeqCst) {
        return Err(connection_unhealthy_error(session, "inspecting schema"));
    }
    ensure_no_user_query(session)?;
    Ok(guard)
}

fn validate_query_request(request: &QueryRequest) -> Result<u32, AppError> {
    let row_cap = request.effective_row_cap()?;
    if request.query_id.trim().is_empty() {
        return Err(AppError::invalid_request("queryId must not be empty."));
    }
    crate::util::params::validate_query_parameters(&request.sql, request.params.as_deref())?;
    Ok(row_cap)
}

#[derive(Default)]
struct LocalResultStoreInner {
    snapshots: HashMap<String, Arc<Mutex<Connection>>>,
    order: VecDeque<String>,
}

/// Bounded registry of in-memory SQLite connections holding result snapshots.
#[derive(Default)]
struct LocalResultStore {
    inner: Mutex<LocalResultStoreInner>,
}

impl LocalResultStore {
    fn new() -> Self {
        Self::default()
    }

    fn insert(&self, snapshot_id: String, connection: Connection) -> Result<(), AppError> {
        let mut inner = lock(&self.inner, "local result snapshots")?;
        if inner.snapshots.remove(&snapshot_id).is_some() {
            inner.order.retain(|entry| entry != &snapshot_id);
        }
        while inner.snapshots.len() >= MAX_LOCAL_RESULT_SNAPSHOTS {
            let Some(oldest) = inner.order.pop_front() else {
                break;
            };
            inner.snapshots.remove(&oldest);
        }
        inner
            .snapshots
            .insert(snapshot_id.clone(), Arc::new(Mutex::new(connection)));
        inner.order.push_back(snapshot_id);
        Ok(())
    }

    fn get(&self, snapshot_id: &str) -> Result<Arc<Mutex<Connection>>, AppError> {
        let inner = lock(&self.inner, "local result snapshots")?;
        inner
            .snapshots
            .get(snapshot_id)
            .cloned()
            .ok_or_else(|| local_result_snapshot_not_found(snapshot_id))
    }

    fn remove(&self, snapshot_id: &str) -> Result<bool, AppError> {
        let mut inner = lock(&self.inner, "local result snapshots")?;
        let removed = inner.snapshots.remove(snapshot_id).is_some();
        inner.order.retain(|entry| entry != snapshot_id);
        Ok(removed)
    }

    fn clear(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.snapshots.clear();
            inner.order.clear();
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.inner
            .lock()
            .map(|inner| inner.snapshots.len())
            .unwrap_or(0)
    }
}

fn local_result_snapshot_not_found(snapshot_id: &str) -> AppError {
    AppError::invalid_request(format!(
        "Result snapshot '{snapshot_id}' was not found. Re-open Local SQL to rebuild it."
    ))
}

fn quote_sqlite_identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn snapshot_column_decl_type(
    column: &ColumnMeta,
    column_index: usize,
    rows: &[Vec<CellValue>],
) -> &'static str {
    let mut groups = 0u8;
    for row in rows {
        let group = match row.get(column_index) {
            Some(CellValue::I64(_)) | Some(CellValue::Bool(_)) => 1,
            Some(CellValue::F64(_)) => 2,
            Some(CellValue::Bytes(_)) => 4,
            Some(CellValue::Text(_)) | Some(CellValue::Json(_)) => 8,
            Some(CellValue::Null) | None => 0,
        };
        groups |= group;
    }
    match groups {
        0 => {
            let type_name = column.type_name.to_ascii_lowercase();
            if type_name.contains("int") || type_name.contains("bool") {
                "INTEGER"
            } else if type_name.contains("real")
                || type_name.contains("floa")
                || type_name.contains("doub")
            {
                "REAL"
            } else if type_name.contains("blob")
                || type_name.contains("bytea")
                || type_name.contains("binary")
            {
                "BLOB"
            } else {
                "TEXT"
            }
        }
        1 => "INTEGER",
        2 => "REAL",
        4 => "BLOB",
        8 => "TEXT",
        // Mixed storage classes use BLOB (NONE) affinity so SQLite never
        // coerces values; each CellValue keeps its exact storage class.
        _ => "BLOB",
    }
}

fn sqlite_value_from_cell(cell: &CellValue) -> Result<SqliteValue, String> {
    match cell {
        CellValue::Null => Ok(SqliteValue::Null),
        CellValue::Bool(value) => Ok(SqliteValue::Integer(if *value { 1 } else { 0 })),
        CellValue::I64(text) => text
            .parse::<i64>()
            .map(SqliteValue::Integer)
            .map_err(|_| format!("Invalid i64 decimal string '{text}'.")),
        CellValue::F64(value) => {
            if value.is_finite() {
                Ok(SqliteValue::Real(*value))
            } else {
                Err("Non-finite f64 values cannot be stored in a result snapshot.".to_owned())
            }
        }
        CellValue::Text(text) | CellValue::Json(text) => Ok(SqliteValue::Text(text.clone())),
        CellValue::Bytes(encoded) => base64_decode(encoded)
            .map(SqliteValue::Blob)
            .map_err(|error| format!("Invalid base64 bytes value: {error}")),
    }
}

fn validate_local_result_sql(sql: &str) -> Result<(), AppError> {
    let statements = split_statements(sql);
    if statements.is_empty() {
        return Err(AppError::invalid_request("SQL must contain a statement."));
    }
    if statements.len() > 1 {
        return Err(AppError::invalid_request(
            "Only one SQL statement is allowed per execution.",
        ));
    }
    let keyword = leading_keyword(sql)
        .ok_or_else(|| AppError::invalid_request("SQL must contain a statement."))?;
    match keyword.as_str() {
        "SELECT" | "WITH" | "VALUES" => Ok(()),
        other => Err(AppError::invalid_request(format!(
            "Local SQL is read-only; '{other}' statements are not allowed."
        ))),
    }
}

fn execute_local_result_query(
    connection: &Mutex<Connection>,
    sql: &str,
    row_cap: u32,
) -> Result<LocalQueryResult, AppError> {
    let started = Instant::now();
    let connection = connection
        .lock()
        .map_err(|_| AppError::internal("The local result snapshot lock was poisoned."))?;
    let mut statement = connection.prepare(sql).map_err(|error| map_sqlite_error(&error))?;
    if !statement.readonly() {
        return Err(AppError::invalid_request(
            "Local SQL is read-only; writing statements are not allowed.",
        ));
    }
    let columns: Vec<ColumnMeta> = statement
        .columns()
        .map(|column| ColumnMeta {
            name: column.name().to_owned(),
            type_name: column.decl_type().unwrap_or("").to_owned(),
            type_oid: None,
            nullable: None,
            primary_key: false,
        })
        .collect();
    let mut rows = statement.query([]).map_err(|error| map_sqlite_error(&error))?;
    let cap = usize::try_from(row_cap).unwrap_or(usize::MAX);
    let mut out_rows = Vec::new();
    let mut truncated = false;
    while out_rows.len() < cap {
        match rows.next().map_err(|error| map_sqlite_error(&error))? {
            Some(row) => out_rows.push(decode_row(row)?),
            None => break,
        }
    }
    if out_rows.len() == cap
        && rows
            .next()
            .map_err(|error| map_sqlite_error(&error))?
            .is_some()
    {
        truncated = true;
    }
    drop(rows);
    drop(statement);
    drop(connection);
    Ok(LocalQueryResult {
        columns,
        rows: out_rows,
        duration_ms: elapsed_ms(started),
        truncated,
    })
}

/// Owns persisted non-secret connection metadata and live database sessions.
///
/// Managed by Tauri as `Arc<ConnectionManager>`. Internal mutexes are only held
/// for short in-memory operations or file persistence — never across `.await`.
pub struct ConnectionManager {
    config_path: PathBuf,
    credentials: Arc<dyn CredentialStore>,
    history: HistoryStore,
    workspace: WorkspaceStore,
    metadata: Mutex<BTreeMap<ConnectionId, ConnectionConfig>>,
    active: Mutex<HashMap<SessionKey, Arc<ActiveSession>>>,
    /// Dedicated PostgreSQL connections used for live session inspection and
    /// backend control so they keep working while the user's session is busy.
    monitors: Mutex<HashMap<SessionKey, Arc<ActiveSession>>>,
    connecting: Mutex<HashSet<SessionKey>>,
    active_queries: Arc<Mutex<HashMap<QueryId, ActiveQuery>>>,
    /// One SSH tunnel per connection ID, reused by every lazy per-database
    /// session and monitoring connection opened under that connection.
    ssh_tunnels: Mutex<HashMap<ConnectionId, ManagedSshTunnel>>,
    /// Serializes tunnel creation so concurrent database sessions cannot spawn
    /// duplicate ssh children for the same connection.
    ssh_tunnel_start_lock: tokio::sync::Mutex<()>,
    /// In-memory SQLite snapshots of loaded query results, keyed by snapshot id
    /// (the frontend uses the tab id). Connections are bounded and dropped on
    /// tab close, new remote query results, or Local SQL exit.
    local_results: LocalResultStore,
}

impl ConnectionManager {
    /// Loads saved metadata from `config_path` (or starts empty if it does not exist).
    pub fn load(
        config_path: PathBuf,
        credentials: Arc<dyn CredentialStore>,
    ) -> Result<Self, AppError> {
        let metadata = load_metadata(&config_path)?;
        let history = HistoryStore::open(&history_path_in(&config_path))?;
        let workspace = WorkspaceStore::open(&workspace_path_in(&config_path))?;
        Ok(Self {
            config_path,
            credentials,
            history,
            workspace,
            metadata: Mutex::new(metadata),
            active: Mutex::new(HashMap::new()),
            monitors: Mutex::new(HashMap::new()),
            connecting: Mutex::new(HashSet::new()),
            active_queries: Arc::new(Mutex::new(HashMap::new())),
            ssh_tunnels: Mutex::new(HashMap::new()),
            ssh_tunnel_start_lock: tokio::sync::Mutex::new(()),
            local_results: LocalResultStore::new(),
        })
    }

    /// Default metadata file path inside a platform app config directory.
    pub fn config_path_in(config_dir: &Path) -> PathBuf {
        config_dir.join(CONNECTIONS_FILE_NAME)
    }

    /// Creates (or replaces) an in-memory `results` table snapshot containing
    /// the supplied columns and rows. Column declarations preserve lossless cell
    /// storage classes; all rows are inserted in one transaction.
    pub fn result_snapshot_create(
        &self,
        snapshot_id: impl Into<String>,
        columns: Vec<ColumnMeta>,
        rows: Vec<Vec<CellValue>>,
    ) -> Result<(), AppError> {
        let snapshot_id = snapshot_id.into();
        if snapshot_id.trim().is_empty() {
            return Err(AppError::invalid_request(
                "snapshotId must not be empty.",
            ));
        }
        if columns.is_empty() {
            return Err(AppError::invalid_request(
                "Result snapshot requires at least one column.",
            ));
        }
        for (row_index, row) in rows.iter().enumerate() {
            if row.len() != columns.len() {
                return Err(AppError::invalid_request(format!(
                    "Snapshot row {} has {} cells, but {} columns were provided.",
                    row_index + 1,
                    row.len(),
                    columns.len()
                )));
            }
        }

        let mut connection = Connection::open_in_memory().map_err(|error| {
            AppError::new(
                ErrorCode::QueryFailed,
                format!("Could not open in-memory result snapshot: {error}"),
            )
        })?;
        let declared_types: Vec<&'static str> = columns
            .iter()
            .enumerate()
            .map(|(index, column)| snapshot_column_decl_type(column, index, &rows))
            .collect();
        let table_columns = columns
            .iter()
            .zip(declared_types.iter())
            .map(|(column, declared)| {
                format!(
                    "{} {declared}",
                    quote_sqlite_identifier(&column.name)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        let create_sql = format!("CREATE TABLE \"results\" ({table_columns})");
        let placeholders = (1..=columns.len())
            .map(|index| format!("?{index}"))
            .collect::<Vec<_>>()
            .join(", ");
        let insert_sql = format!("INSERT INTO \"results\" VALUES ({placeholders})");

        let transaction = connection
            .transaction()
            .map_err(|error| map_sqlite_error(&error))?;
        transaction
            .execute_batch(&create_sql)
            .map_err(|error| map_sqlite_error(&error))?;
        {
            let mut statement = transaction
                .prepare(&insert_sql)
                .map_err(|error| map_sqlite_error(&error))?;
            for (row_index, row) in rows.iter().enumerate() {
                let mut values = Vec::with_capacity(columns.len());
                for (column_index, cell) in row.iter().enumerate() {
                    let value = sqlite_value_from_cell(cell).map_err(|message| {
                        AppError::invalid_request(format!(
                            "Snapshot row {} column '{}': {message}",
                            row_index + 1,
                            columns[column_index].name
                        ))
                    })?;
                    values.push(value);
                }
                statement
                    .execute(rusqlite::params_from_iter(values.iter()))
                    .map_err(|error| map_sqlite_error(&error))?;
            }
        }
        transaction
            .commit()
            .map_err(|error| map_sqlite_error(&error))?;
        self.local_results.insert(snapshot_id, connection)
    }

    /// Executes one read-only SQL statement against an in-memory result
    /// snapshot using `spawn_blocking`, returning all rows up to the effective
    /// row cap.
    pub async fn result_snapshot_query(
        &self,
        snapshot_id: impl AsRef<str>,
        sql: impl AsRef<str>,
        row_cap: Option<u32>,
    ) -> Result<LocalQueryResult, AppError> {
        let snapshot_id = snapshot_id.as_ref();
        let sql = sql.as_ref();
        validate_local_result_sql(sql)?;
        let row_cap = match row_cap {
            None => DEFAULT_ROW_CAP,
            Some(0) => {
                return Err(AppError::invalid_request(
                    "rowCap must be at least 1 (or omitted for the default).",
                ))
            }
            Some(cap) => cap.min(MAX_ROW_CAP),
        };
        let connection = self.local_results.get(snapshot_id)?;
        let sql = sql.to_owned();
        tokio::task::spawn_blocking(move || {
            execute_local_result_query(&connection, &sql, row_cap)
        })
        .await
        .map_err(|error| {
            AppError::internal(format!(
                "Local result query task failed to complete: {error}"
            ))
        })?
    }

    /// Drops an in-memory result snapshot. Idempotent for unknown IDs.
    pub fn result_snapshot_drop(&self, snapshot_id: impl AsRef<str>) -> Result<(), AppError> {
        self.local_results.remove(snapshot_id.as_ref())?;
        Ok(())
    }

    /// Lists recorded query history, optionally filtered by search and connection.
    pub fn history_list(
        &self,
        search: Option<&str>,
        connection_id: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<QueryHistoryEntry>, AppError> {
        self.history.list(search, connection_id, limit)
    }

    /// Deletes one history entry.
    pub fn history_delete(&self, id: i64) -> Result<bool, AppError> {
        self.history.delete(id)
    }

    /// Clears all history, or history for one connection.
    pub fn history_clear(&self, connection_id: Option<&str>) -> Result<u64, AppError> {
        self.history.clear(connection_id)
    }

    /// Loads persisted workspace tabs (metadata and SQL only, never results).
    pub fn workspace_load_tabs(&self) -> Result<Vec<WorkspaceTab>, AppError> {
        self.workspace.load_tabs()
    }

    /// Atomically replaces persisted workspace tabs and active-tab state.
    pub fn workspace_save_tabs(
        &self,
        tabs: &[WorkspaceTab],
        active_tab_id: Option<&str>,
    ) -> Result<(), AppError> {
        self.workspace.save_tabs(tabs, active_tab_id)
    }

    /// Lists connection-independent workbooks.
    pub fn workbook_list(&self) -> Result<Vec<Workbook>, AppError> {
        self.workspace.list_workbooks()
    }

    /// Lists saved queries for one workbook.
    pub fn workbook_list_queries(&self, workbook_id: &str) -> Result<Vec<WorkbookQuery>, AppError> {
        self.workspace.list_queries(workbook_id)
    }

    /// Creates a workbook.
    pub fn workbook_create(&self, name: &str) -> Result<Workbook, AppError> {
        self.workspace.create_workbook(name)
    }

    /// Renames a workbook.
    pub fn workbook_rename(&self, workbook_id: &str, name: &str) -> Result<Workbook, AppError> {
        self.workspace.rename_workbook(workbook_id, name)
    }

    /// Deletes a workbook and cascades to its saved queries.
    pub fn workbook_delete(&self, workbook_id: &str) -> Result<bool, AppError> {
        self.workspace.delete_workbook(workbook_id)
    }

    /// Saves a new query in a workbook.
    pub fn workbook_save_query(
        &self,
        workbook_id: &str,
        title: &str,
        sql: &str,
    ) -> Result<WorkbookQuery, AppError> {
        self.workspace.save_query(workbook_id, title, sql)
    }

    /// Updates a saved workbook query's title and/or SQL.
    pub fn workbook_update_query(
        &self,
        query_id: &str,
        title: Option<&str>,
        sql: Option<&str>,
    ) -> Result<WorkbookQuery, AppError> {
        self.workspace.update_query(query_id, title, sql)
    }

    /// Deletes a saved workbook query.
    pub fn workbook_delete_query(&self, query_id: &str) -> Result<bool, AppError> {
        self.workspace.delete_query(query_id)
    }

    /// Reorders queries within one workbook.
    pub fn workbook_reorder_queries(
        &self,
        workbook_id: &str,
        query_ids: &[String],
    ) -> Result<(), AppError> {
        self.workspace.reorder_queries(workbook_id, query_ids)
    }

    /// Returns all saved, non-secret connection configurations, sorted by name.
    pub fn list_connections(&self) -> Result<Vec<ConnectionConfig>, AppError> {
        let metadata = lock(&self.metadata, "connection metadata")?;
        let mut connections: Vec<ConnectionConfig> = metadata.values().cloned().collect();
        connections.sort_by(|left, right| {
            left.name()
                .to_lowercase()
                .cmp(&right.name().to_lowercase())
                .then_with(|| left.id().cmp(right.id()))
        });
        Ok(connections)
    }

    /// Creates or updates saved metadata and (when supplied) stores the password
    /// in the Keychain keyed by the connection UUID.
    ///
    /// - An empty `id` is replaced with a new UUID v4.
    /// - `password = Some(...)` replaces the stored password.
    /// - `password = None` preserves an existing stored password.
    pub fn save_connection(
        &self,
        mut config: ConnectionConfig,
        password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionConfig, AppError> {
        let connection_id = if config.id().trim().is_empty() {
            Uuid::new_v4().to_string()
        } else {
            let parsed = Uuid::parse_str(config.id())
                .map_err(|_| AppError::invalid_request("Connection id must be a valid UUID."))?;
            parsed.to_string()
        };
        config.set_id(connection_id.clone());
        config.validate().map_err(AppError::invalid_request)?;

        if matches!(config, ConnectionConfig::Sqlite { .. }) && password.is_some() {
            return Err(AppError::invalid_request(
                "SQLite connections do not use passwords; omit the password field.",
            ));
        }

        let ssh_accepts_secret = matches!(
            &config,
            ConnectionConfig::Postgres { ssh: Some(ssh), .. }
                if ssh.enabled && !matches!(ssh.auth_method, SshAuthMethod::Agent)
        );
        if ssh_secret.is_some() && !ssh_accepts_secret {
            return Err(AppError::invalid_request(
                "SSH passwords or passphrases are only used when the SSH tunnel is enabled with password or key authentication.",
            ));
        }

        if let Some(password) = password {
            self.credentials.set_password(&connection_id, &password)?;
        } else if matches!(config, ConnectionConfig::Sqlite { .. }) {
            // Clean up a credential if this UUID was previously a PostgreSQL connection.
            self.credentials.delete_password(&connection_id)?;
        }

        if let Some(secret) = ssh_secret {
            self.credentials.set_ssh_secret(&connection_id, &secret)?;
        } else if !ssh_accepts_secret {
            // SSH disabled, agent auth, or non-PostgreSQL: never keep a stale
            // SSH password/passphrase in Keychain.
            self.credentials.delete_ssh_secret(&connection_id)?;
        }

        let mut metadata = lock(&self.metadata, "connection metadata")?;
        let previous = metadata.insert(connection_id.clone(), config.clone());
        if let Err(error) = persist_metadata(&self.config_path, &metadata) {
            match previous {
                Some(previous) => {
                    metadata.insert(connection_id, previous);
                }
                None => {
                    metadata.remove(&connection_id);
                }
            }
            return Err(error);
        }

        Ok(config)
    }

    /// Removes saved metadata, deletes the Keychain password, and closes every
    /// active session for the connection. Idempotent for unknown IDs.
    pub fn delete_connection(&self, connection_id: &str) -> Result<(), AppError> {
        self.cancel_queries_for_connection(connection_id)?;
        self.close_connection_sessions(connection_id)?;

        let mut metadata = lock(&self.metadata, "connection metadata")?;
        if let Some(removed) = metadata.remove(connection_id) {
            if let Err(error) = persist_metadata(&self.config_path, &metadata) {
                metadata.insert(connection_id.to_owned(), removed);
                return Err(error);
            }
        }
        drop(metadata);

        self.credentials.delete_password(connection_id)?;
        self.credentials.delete_ssh_secret(connection_id)?;
        Ok(())
    }

    /// Tests an unsaved or saved configuration without registering a session.
    ///
    /// `password_override` takes precedence over a password previously saved
    /// under `config.id`; `ssh_secret_override` similarly overrides the saved
    /// SSH password/passphrase.
    pub async fn test_connection(
        &self,
        config: ConnectionConfig,
        password_override: Option<String>,
        ssh_secret_override: Option<String>,
    ) -> Result<ConnectionTestResult, AppError> {
        config.validate().map_err(AppError::invalid_request)?;
        let started = Instant::now();

        match config {
            ConnectionConfig::Sqlite {
                path, read_only, ..
            } => {
                let opened = tokio::task::spawn_blocking(move || probe_sqlite(&path, read_only))
                    .await
                    .map_err(|error| {
                        AppError::connection_failed(format!(
                            "SQLite test task failed to complete: {error}"
                        ))
                    })??;
                let server_version = format!("SQLite {}", opened.version);
                drop(opened.connection);
                Ok(ConnectionTestResult {
                    server_version,
                    latency_ms: elapsed_ms(started),
                })
            }
            ConnectionConfig::Postgres { .. } => {
                let password = match password_override {
                    Some(password) => Some(password),
                    None => {
                        if config.id().trim().is_empty() {
                            None
                        } else {
                            self.credentials.get_password(config.id())?
                        }
                    }
                };
                let ssh_secret =
                    self.resolve_ssh_secret(&config, ssh_secret_override.as_deref())?;
                let tunnel = if config.ssh_enabled() {
                    Some(spawn_ssh_tunnel(&config, ssh_secret).await?)
                } else {
                    None
                };
                let tunnel_port = tunnel.as_ref().map(SshTunnel::local_port);
                let probe_result = probe_postgres(&config, password.as_deref(), tunnel_port).await;
                // Tear down the temporary tunnel on every exit path (success or
                // error) before returning to the caller.
                drop(tunnel);
                let version = probe_result?;
                Ok(ConnectionTestResult {
                    server_version: format!("PostgreSQL {version}"),
                    latency_ms: elapsed_ms(started),
                })
            }
        }
    }

    /// Connects the connection's configured default database using saved
    /// metadata and the Keychain password. Calling `connect` for an
    /// already-connected ID returns its existing `ConnectionInfo`.
    pub async fn connect(&self, connection_id: &str) -> Result<ConnectionInfo, AppError> {
        let config = self.saved_config(connection_id)?;
        let database = default_database_for(&config);
        let key = SessionKey {
            connection_id: connection_id.to_owned(),
            database,
        };

        {
            let active = lock(&self.active, "active connections")?;
            if let Some(session) = active.get(&key) {
                return Ok(session.info.clone());
            }
        }

        self.ensure_session_open(&config, &key)
            .await
            .map(|session| session.info.clone())
    }

    /// Lazily opens or reuses a session for `(connection_id, database_name)`.
    ///
    /// PostgreSQL connections are bound to a database at connect time, so
    /// switching a tab to another database opens/reuses a separate session
    /// keyed by `(connection_id, database_name)` using the saved config and
    /// Keychain password. SQLite always resolves to `"main"`.
    pub async fn ensure_database_session(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<ConnectionInfo, AppError> {
        let session = self.session_for(connection_id, database_name).await?;
        Ok(session.info.clone())
    }

    /// Disconnects every active session for `connection_id`. Idempotent for
    /// unknown/already-closed IDs.
    pub fn disconnect(&self, connection_id: &str) -> Result<(), AppError> {
        self.cancel_queries_for_connection(connection_id)?;
        self.close_connection_sessions(connection_id)
    }

    fn close_connection_sessions(&self, connection_id: &str) -> Result<(), AppError> {
        let (sessions, monitors) = {
            let mut active = lock(&self.active, "active connections")?;
            let keys: Vec<SessionKey> = active
                .keys()
                .filter(|key| key.connection_id == connection_id)
                .cloned()
                .collect();
            let sessions = keys
                .into_iter()
                .filter_map(|key| active.remove(&key))
                .collect::<Vec<_>>();
            let monitors = {
                let mut monitor_map = lock(&self.monitors, "monitor sessions")?;
                let monitor_keys: Vec<SessionKey> = monitor_map
                    .keys()
                    .filter(|key| key.connection_id == connection_id)
                    .cloned()
                    .collect();
                monitor_keys
                    .into_iter()
                    .filter_map(|key| monitor_map.remove(&key))
                    .collect::<Vec<_>>()
            };
            (sessions, monitors)
        };
        for session in sessions {
            close_session(session);
        }
        for monitor in monitors {
            close_session(monitor);
        }
        self.close_ssh_tunnel(connection_id);
        Ok(())
    }

    /// Returns whether any live session is registered for `connection_id`.
    pub fn is_connected(&self, connection_id: &str) -> Result<bool, AppError> {
        let active = lock(&self.active, "active connections")?;
        Ok(active.keys().any(|key| key.connection_id == connection_id))
    }

    /// Returns whether a session is open for the exact `(connection_id, database)` pair.
    pub fn is_database_connected(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<bool, AppError> {
        let key = self.resolve_session_key(connection_id, database_name)?;
        let active = lock(&self.active, "active connections")?;
        Ok(active.contains_key(&key))
    }

    /// Returns whether a query ID is currently registered as active.
    pub fn is_query_active(&self, query_id: &str) -> Result<bool, AppError> {
        let registry = lock(&self.active_queries, "active queries")?;
        Ok(registry.contains_key(query_id))
    }

    /// Returns a dedicated PostgreSQL monitoring connection for the requested
    /// connection/database. It is separate from the user's live session so
    /// session inspection and cancellation still work while a long query is
    /// running on that session.
    async fn postgres_admin_session(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<Arc<ActiveSession>, AppError> {
        let config = self.saved_config(connection_id)?;
        if !matches!(config, ConnectionConfig::Postgres { .. }) {
            return Err(postgres_session_admin_unsupported());
        }
        if !self.is_connected(connection_id)? {
            return Err(AppError::connection_not_found(connection_id));
        }
        let key = SessionKey {
            connection_id: connection_id.to_owned(),
            database: resolve_session_database(&config, database_name)?,
        };

        let existing = {
            let mut monitor_map = lock(&self.monitors, "monitor sessions")?;
            match monitor_map.get(&key).cloned() {
                Some(session)
                    if session.healthy.load(Ordering::SeqCst)
                        && match &session.connection {
                            ActiveConnection::Postgres(postgres) => {
                                !postgres.client.is_closed()
                            }
                            ActiveConnection::Sqlite(_) => false,
                        } =>
                {
                    Some(session)
                }
                Some(_) => {
                    monitor_map.remove(&key);
                    None
                }
                None => None,
            }
        };
        if let Some(session) = existing {
            return Ok(session);
        }

        let opened = self.open_session(&config, Some(key.database.as_str())).await?;
        let session = Arc::new(opened);

        let replaced = {
            let active = lock(&self.active, "active connections")?;
            if !active
                .keys()
                .any(|item| item.connection_id == connection_id)
            {
                drop(active);
                drop(session);
                return Err(AppError::connection_not_found(connection_id));
            }
            let mut monitor_map = lock(&self.monitors, "monitor sessions")?;
            if let Some(existing) = monitor_map.get(&key).cloned() {
                let usable = existing.healthy.load(Ordering::SeqCst)
                    && match &existing.connection {
                        ActiveConnection::Postgres(postgres) => !postgres.client.is_closed(),
                        ActiveConnection::Sqlite(_) => false,
                    };
                if usable {
                    drop(monitor_map);
                    drop(active);
                    close_session(session);
                    return Ok(existing);
                }
            }
            monitor_map.insert(key, Arc::clone(&session))
        };
        if let Some(old) = replaced {
            close_session(old);
        }
        Ok(session)
    }

    fn saved_config(&self, connection_id: &str) -> Result<ConnectionConfig, AppError> {
        let metadata = lock(&self.metadata, "connection metadata")?;
        metadata
            .get(connection_id)
            .cloned()
            .ok_or_else(|| AppError::connection_not_found(connection_id))
    }

    fn resolve_session_key(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<SessionKey, AppError> {
        let config = self.saved_config(connection_id)?;
        let database = resolve_session_database(&config, database_name)?;
        Ok(SessionKey {
            connection_id: connection_id.to_owned(),
            database,
        })
    }

    fn active_session_for(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<Arc<ActiveSession>, AppError> {
        let key = self.resolve_session_key(connection_id, database_name)?;
        let active = lock(&self.active, "active connections")?;
        active
            .get(&key)
            .cloned()
            .ok_or_else(|| AppError::connection_not_found(&key.connection_id))
    }

    async fn session_for(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<Arc<ActiveSession>, AppError> {
        let config = self.saved_config(connection_id)?;
        let database = resolve_session_database(&config, database_name)?;
        let key = SessionKey {
            connection_id: connection_id.to_owned(),
            database,
        };

        let (stale, may_open) = {
            let mut active = lock(&self.active, "active connections")?;
            if let Some(session) = active.get(&key).cloned() {
                if session.healthy.load(Ordering::SeqCst) {
                    return Ok(session);
                }
                (active.remove(&key), true)
            } else {
                (
                    None,
                    active
                        .keys()
                        .any(|item| item.connection_id == connection_id),
                )
            }
        };
        if let Some(stale) = stale {
            close_session(stale);
        }
        if !may_open {
            return Err(AppError::connection_not_found(connection_id));
        }

        self.ensure_session_open(&config, &key).await?;
        let active = lock(&self.active, "active connections")?;
        active
            .get(&key)
            .cloned()
            .ok_or_else(|| AppError::connection_not_found(connection_id))
    }

    async fn ensure_session_open(
        &self,
        config: &ConnectionConfig,
        key: &SessionKey,
    ) -> Result<Arc<ActiveSession>, AppError> {
        let stale = {
            let mut active = lock(&self.active, "active connections")?;
            if let Some(session) = active.get(key).cloned() {
                if session.healthy.load(Ordering::SeqCst) {
                    return Ok(session);
                }
                active.remove(key)
            } else {
                None
            }
        };
        if let Some(stale) = stale {
            close_session(stale);
        }

        {
            let mut connecting = lock(&self.connecting, "connecting connections")?;
            if !connecting.insert(key.clone()) {
                let name = config.name().trim();
                let display = if name.is_empty() {
                    key.connection_id.as_str()
                } else {
                    name
                };
                return Err(AppError::connection_busy(format!(
                    "Connection '{display}' database '{}' is already being opened.",
                    key.database
                )));
            }
        }

        let guard = ConnectingGuard {
            manager: self,
            key: key.clone(),
        };

        let opened = self
            .open_session(config, Some(key.database.as_str()))
            .await?;
        let session = Arc::new(opened);

        let mut active = lock(&self.active, "active connections")?;
        if let Some(existing) = active.get(key) {
            let existing_session = Arc::clone(existing);
            drop(active);
            session.connection.shutdown();
            drop(guard);
            return Ok(existing_session);
        }
        active.insert(key.clone(), Arc::clone(&session));
        drop(active);
        drop(guard);

        Ok(session)
    }

    /// Lists live PostgreSQL sessions from `pg_stat_activity`, ordered with
    /// blocked/active/longest-running sessions first. SQLite connections return
    /// a clean `unsupported` error.
    pub async fn pg_list_sessions(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<Vec<PgSessionInfo>, AppError> {
        let session = self
            .postgres_admin_session(connection_id, database_name)
            .await?;
        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::session::list_sessions(&postgres.client).await
            }
            ActiveConnection::Sqlite(_) => Err(postgres_session_admin_unsupported()),
        }
    }

    /// Requests cancellation of another backend via `pg_cancel_backend(pid)`.
    pub async fn pg_cancel_backend(
        &self,
        connection_id: &str,
        pid: i32,
    ) -> Result<bool, AppError> {
        if pid <= 0 {
            return Err(AppError::invalid_request(
                "Backend PID must be a positive integer.",
            ));
        }
        let session = self.postgres_admin_session(connection_id, None).await?;
        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::session::cancel_backend(&postgres.client, pid).await
            }
            ActiveConnection::Sqlite(_) => Err(postgres_session_admin_unsupported()),
        }
    }

    /// Terminates another backend via `pg_terminate_backend(pid)`.
    pub async fn pg_terminate_backend(
        &self,
        connection_id: &str,
        pid: i32,
    ) -> Result<bool, AppError> {
        if pid <= 0 {
            return Err(AppError::invalid_request(
                "Backend PID must be a positive integer.",
            ));
        }
        let session = self.postgres_admin_session(connection_id, None).await?;
        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::session::terminate_backend(&postgres.client, pid).await
            }
            ActiveConnection::Sqlite(_) => Err(postgres_session_admin_unsupported()),
        }
    }

    /// Lists selectable databases for a connection. PostgreSQL queries
    /// `pg_database`; SQLite returns the single `"main"` database.
    pub async fn list_databases(&self, connection_id: &str) -> Result<Vec<String>, AppError> {
        let config = self.saved_config(connection_id)?;
        match config {
            ConnectionConfig::Sqlite { .. } => Ok(vec!["main".to_owned()]),
            ConnectionConfig::Postgres { .. } => {
                let session = self.session_for(connection_id, None).await?;
                let _guard = acquire_schema_op(&session).await?;
                match &session.connection {
                    ActiveConnection::Postgres(postgres) => {
                        crate::db::postgres::schema::list_databases(&postgres.client).await
                    }
                    ActiveConnection::Sqlite(_) => Err(AppError::internal(
                        "Expected a PostgreSQL session for database listing.",
                    )),
                }
            }
        }
    }

    /// Returns the root schema nodes for a live connection/database.
    pub async fn schema_get_roots(&self, connection_id: &str) -> Result<Vec<SchemaNode>, AppError> {
        self.schema_get_roots_in(connection_id, None).await
    }

    /// Returns the root schema nodes for an explicit database (defaulting to
    /// the connection's configured database when omitted).
    pub async fn schema_get_roots_in(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
    ) -> Result<Vec<SchemaNode>, AppError> {
        let session = self.session_for(connection_id, database_name).await?;
        let _guard = acquire_schema_op(&session).await?;
        let children = match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::schema::get_roots(&postgres.client).await?
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::schema::get_roots(Arc::clone(&sqlite.connection)).await?
            }
        };

        let mut registry = lock(&session.node_registry, "schema node registry")?;
        Ok(children
            .into_iter()
            .map(|child| registry.to_node(child.key, None, child.detail))
            .collect())
    }

    /// Loads the immediate children of a schema node.
    pub async fn schema_get_children(
        &self,
        connection_id: &str,
        node_id: &str,
    ) -> Result<Vec<SchemaNode>, AppError> {
        self.schema_get_children_in(connection_id, None, node_id).await
    }

    /// Loads the immediate children of a schema node in a specific database.
    pub async fn schema_get_children_in(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
        node_id: &str,
    ) -> Result<Vec<SchemaNode>, AppError> {
        let session = self.session_for(connection_id, database_name).await?;
        let key = {
            let registry = lock(&session.node_registry, "schema node registry")?;
            registry.resolve(node_id).cloned()
        }
        .ok_or_else(|| {
            AppError::invalid_request(format!(
                "Schema node '{node_id}' is not valid for this connection."
            ))
        })?;

        if !key.expandable() {
            return Err(AppError::invalid_request(
                "The requested schema node has no children.",
            ));
        }

        let _guard = acquire_schema_op(&session).await?;
        let children = match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::schema::get_children(&postgres.client, &key).await?
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::schema::get_children(Arc::clone(&sqlite.connection), key).await?
            }
        };

        let parent_id = Some(node_id.to_owned());
        let mut registry = lock(&session.node_registry, "schema node registry")?;
        Ok(children
            .into_iter()
            .map(|child| registry.to_node(child.key, parent_id.clone(), child.detail))
            .collect())
    }

    /// Returns ordered column metadata for a relation node.
    pub async fn schema_get_columns(
        &self,
        connection_id: &str,
        node_id: &str,
    ) -> Result<Vec<ColumnMeta>, AppError> {
        self.schema_get_columns_in(connection_id, None, node_id).await
    }

    /// Returns ordered column metadata for a relation node in a database.
    pub async fn schema_get_columns_in(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
        node_id: &str,
    ) -> Result<Vec<ColumnMeta>, AppError> {
        let session = self.session_for(connection_id, database_name).await?;
        let relation = {
            let registry = lock(&session.node_registry, "schema node registry")?;
            match registry.resolve(node_id) {
                Some(NodeKey::Relation(relation)) => Ok(relation.clone()),
                Some(_) => Err(AppError::invalid_request(
                    "schema_get_columns requires a table, view, or materialized view node.",
                )),
                None => Err(AppError::invalid_request(format!(
                    "Schema node '{node_id}' is not valid for this connection."
                ))),
            }
        }?;

        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::schema::get_columns(&postgres.client, &relation).await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::schema::get_columns(Arc::clone(&sqlite.connection), relation)
                    .await
            }
        }
    }

    /// Returns reconstructed/stored DDL for a schema tree object node.
    pub async fn schema_get_ddl(
        &self,
        connection_id: &str,
        node_id: &str,
    ) -> Result<String, AppError> {
        self.schema_get_ddl_in(connection_id, None, node_id).await
    }

    /// Returns DDL for a schema tree object node in a specific database.
    pub async fn schema_get_ddl_in(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
        node_id: &str,
    ) -> Result<String, AppError> {
        let session = self.session_for(connection_id, database_name).await?;
        let key = {
            let registry = lock(&session.node_registry, "schema node registry")?;
            match registry.resolve(node_id) {
                Some(
                    key @ (NodeKey::Relation(_)
                    | NodeKey::Index { .. }
                    | NodeKey::Trigger { .. }),
                ) => Ok(key.clone()),
                Some(_) => Err(AppError::invalid_request(
                    "schema_get_ddl requires a table, view, materialized view, index, or trigger node.",
                )),
                None => Err(AppError::invalid_request(format!(
                    "Schema node '{node_id}' is not valid for this connection."
                ))),
            }
        }?;

        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::schema::get_ddl(&postgres.client, &key).await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::schema::get_ddl(Arc::clone(&sqlite.connection), key).await
            }
        }
    }

    /// Resolves a table/view by name and returns its catalog column metadata.
    pub async fn schema_get_relation_info(
        &self,
        connection_id: &str,
        schema: Option<String>,
        name: String,
    ) -> Result<RelationInfo, AppError> {
        self.schema_get_relation_info_in(connection_id, None, schema, name)
            .await
    }

    /// Resolves a table/view in a specific database by name.
    pub async fn schema_get_relation_info_in(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
        schema: Option<String>,
        name: String,
    ) -> Result<RelationInfo, AppError> {
        if name.trim().is_empty() {
            return Err(AppError::invalid_request(
                "Relation name must not be empty.",
            ));
        }
        let session = self.session_for(connection_id, database_name).await?;
        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::schema::get_relation_info(
                    &postgres.client,
                    schema.as_deref(),
                    &name,
                )
                .await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::schema::get_relation_info(
                    Arc::clone(&sqlite.connection),
                    schema,
                    name,
                )
                .await
            }
        }
    }

    /// Returns column-to-column foreign-key metadata for a table or view.
    pub async fn schema_get_foreign_keys(
        &self,
        connection_id: &str,
        schema: Option<String>,
        table: String,
    ) -> Result<Vec<ForeignKeyMeta>, AppError> {
        self.schema_get_foreign_keys_in(connection_id, None, schema, table)
            .await
    }

    /// Returns foreign-key metadata for a table/view in a specific database.
    pub async fn schema_get_foreign_keys_in(
        &self,
        connection_id: &str,
        database_name: Option<&str>,
        schema: Option<String>,
        table: String,
    ) -> Result<Vec<ForeignKeyMeta>, AppError> {
        if table.trim().is_empty() {
            return Err(AppError::invalid_request(
                "Table name must not be empty.",
            ));
        }
        let session = self.session_for(connection_id, database_name).await?;
        let _guard = acquire_schema_op(&session).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::schema::get_foreign_keys(
                    &postgres.client,
                    schema.as_deref(),
                    &table,
                )
                .await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::schema::get_foreign_keys(
                    Arc::clone(&sqlite.connection),
                    schema,
                    table,
                )
                .await
            }
        }
    }

    /// Executes a validated batch of parameterized `INSERT` / `UPDATE` /
    /// `DELETE` statements inside one transaction. Each statement must affect
    /// exactly one row; otherwise the entire transaction is rolled back.
    pub async fn execute_batch_update(
        &self,
        request: BatchUpdateRequest,
    ) -> Result<BatchUpdateResult, AppError> {
        crate::db::update::validate_request(&request)?;
        let session = self
            .session_for(&request.connection_id, request.database_name.as_deref())
            .await?;
        if session.info.read_only {
            return Err(AppError::invalid_request(
                "Connection is read-only; writes are not allowed.",
            ));
        }
        let slot_id = format!("__batch_update__{}", Uuid::new_v4());
        let _guard = acquire_busy_slot(&session, &slot_id).await?;
        match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::update::execute_batch_update(&postgres.client, &request).await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::update::execute_batch_update(
                    Arc::clone(&sqlite.connection),
                    request.clone(),
                )
                .await
            }
        }
    }

    /// Imports a CSV/JSON/JSONL file into a table using the session's single
    /// execution slot. Cancellable via `query_cancel(query_id)`; the import is
    /// transactional and rolls back on error or cancellation.
    pub async fn import_table(
        &self,
        request: ImportRequest,
        on_progress: Option<crate::db::import::ImportProgressCallback>,
    ) -> Result<ImportResult, AppError> {
        let plan = crate::db::import::validate_request(&request)?;
        let session = self
            .session_for(&request.connection_id, request.database_name.as_deref())
            .await?;
        if session.info.read_only {
            return Err(AppError::invalid_request(
                "Connection is read-only; imports are not allowed.",
            ));
        }

        let started = Instant::now();
        let (cancel_requested, guard) = self
            .begin_query_slot_after_schema_wait(&session, &request.query_id)
            .await?;
        let mut progress = crate::db::import::ImportProgressEmitter::new(
            request.query_id.clone(),
            on_progress,
        );

        let result = match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::import::import_table(
                    &postgres.client,
                    &plan,
                    Arc::clone(&cancel_requested),
                    &mut progress,
                )
                .await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::import::import_table(
                    Arc::clone(&sqlite.connection),
                    Arc::clone(&sqlite.interrupt_handle),
                    plan.clone(),
                    Arc::clone(&cancel_requested),
                    progress,
                )
                .await
            }
        };
        drop(guard);

        match result {
            Ok(outcome) => Ok(ImportResult {
                query_id: request.query_id,
                rows_imported: if outcome.canceled {
                    0
                } else {
                    outcome.rows_imported
                },
                rows_skipped: if outcome.canceled {
                    0
                } else {
                    outcome.rows_skipped
                },
                elapsed_ms: elapsed_ms(started),
                canceled: outcome.canceled,
                used_copy: outcome.used_copy,
            }),
            Err(error) => {
                if let ActiveConnection::Postgres(postgres) = &session.connection {
                    if postgres.client.is_closed() {
                        session.healthy.store(false, Ordering::SeqCst);
                        self.invalidate_session(&session);
                    }
                }
                Err(error)
            }
        }
    }

    /// Validates and starts a query, claiming the session's single in-flight
    /// slot and registering its cancellation handle before spawning the driver.
    pub fn start_query(self: &Arc<Self>, request: QueryRequest) -> Result<RunningQuery, AppError> {
        let row_cap = validate_query_request(&request)?;
        let session = self.active_session_for(
            &request.connection_id,
            request.database_name.as_deref(),
        )?;
        // Synchronous callers cannot await the async schema lock; if a schema
        // operation is active they get connectionBusy. Async command paths use
        // `start_query_async` and wait briefly for brief schema lookups.
        let schema_guard = session.schema_lock.try_lock().map_err(|_| {
            connection_busy_error(&session, "already has an in-flight schema operation.")
        })?;
        let (cancel_requested, guard) = self.begin_query_slot(&session, &request.query_id)?;
        drop(schema_guard);
        Ok(self.spawn_query(request, session, row_cap, cancel_requested, guard))
    }

    /// Resolves/lazily opens the tab's database session, then starts the query.
    /// Waits briefly (bounded) behind an in-flight schema operation on the same
    /// session before claiming the single user-query slot.
    pub async fn start_query_async(
        self: &Arc<Self>,
        request: QueryRequest,
    ) -> Result<RunningQuery, AppError> {
        let row_cap = validate_query_request(&request)?;
        let session = self
            .session_for(&request.connection_id, request.database_name.as_deref())
            .await?;
        let (cancel_requested, guard) = self
            .begin_query_slot_after_schema_wait(&session, &request.query_id)
            .await?;
        Ok(self.spawn_query(request, session, row_cap, cancel_requested, guard))
    }

    /// Starts the driver task for a query whose slot and active-query registry
    /// entry have already been claimed.
    fn spawn_query(
        self: &Arc<Self>,
        request: QueryRequest,
        session: Arc<ActiveSession>,
        row_cap: u32,
        cancel_requested: CancelFlag,
        guard: ActiveQueryGuard,
    ) -> RunningQuery {
        let query_id = request.query_id.clone();
        let connection_id = request.connection_id.clone();
        let sql = request.sql.clone();
        let params = request.params.clone();
        let should_record_history = request.record_history.unwrap_or(true);
        let history_sql = sql.clone();
        let history_connection_name = session.info.name.clone();
        let history_driver = session.info.driver;

        let (sender, receiver) = mpsc::channel::<QueryEvent>(8);
        let manager = Arc::clone(self);
        let driver_session = Arc::clone(&session);
        let driver_query_id = query_id.clone();
        let driver = tokio::spawn(async move {
            let started = Instant::now();
            let outcome = match &driver_session.connection {
                ActiveConnection::Postgres(postgres) => {
                    crate::db::postgres::query::execute_query(
                        postgres.client.clone(),
                        postgres.cancel_token.clone(),
                        postgres.tls.clone(),
                        driver_query_id.clone(),
                        sql,
                        params,
                        row_cap,
                        cancel_requested,
                        sender.clone(),
                    )
                    .await
                }
                ActiveConnection::Sqlite(sqlite) => {
                    crate::db::sqlite::query::execute_query(
                        Arc::clone(&sqlite.connection),
                        Arc::clone(&sqlite.interrupt_handle),
                        driver_query_id.clone(),
                        sql,
                        params,
                        row_cap,
                        cancel_requested,
                        sender.clone(),
                    )
                    .await
                }
            };

            let duration_ms = elapsed_ms(started);
            let record_history =
                |status: HistoryStatus, rows_returned: u64, error_message: Option<&str>| {
                    if !should_record_history {
                        return;
                    }
                    let entry = NewHistoryEntry {
                        connection_id: &connection_id,
                        connection_name: &history_connection_name,
                        driver: history_driver,
                        sql: &history_sql,
                        duration_ms,
                        rows_returned,
                        status,
                        error_message,
                    };
                    if let Err(error) = manager.history.record(&entry) {
                        eprintln!(
                            "dbloon: failed to record query history: {}",
                            error.message
                        );
                    }
                };
            match outcome {
                DriverOutcome::Finished {
                    canceled,
                    truncated,
                    rows_returned,
                    rows_affected,
                    connection_healthy,
                } => {
                    if !connection_healthy {
                        driver_session.healthy.store(false, Ordering::SeqCst);
                    }
                    let status = if canceled {
                        HistoryStatus::Canceled
                    } else if truncated {
                        HistoryStatus::Truncated
                    } else {
                        HistoryStatus::Success
                    };
                    record_history(status, rows_returned, None);
                    let stats = QueryStats {
                        query_id: driver_query_id.clone(),
                        rows_returned,
                        rows_affected,
                        duration_ms,
                        canceled,
                        truncated,
                        row_cap,
                    };
                    let _ = sender
                        .send(QueryEvent::Finished {
                            query_id: driver_query_id.clone(),
                            stats,
                        })
                        .await;
                }
                DriverOutcome::Failed(error) => {
                    record_history(HistoryStatus::Failed, 0, Some(&error.message));
                    let _ = sender
                        .send(QueryEvent::Failed {
                            query_id: driver_query_id.clone(),
                            error,
                        })
                        .await;
                }
                DriverOutcome::ChannelClosed => {}
            }

            drop(sender);
            drop(guard);
            if !driver_session.healthy.load(Ordering::SeqCst) {
                manager.invalidate_session(&driver_session);
            }
        });

        RunningQuery {
            query_id,
            receiver,
            driver,
        }
    }

    /// Waits (bounded by `SCHEMA_WAIT_TIMEOUT`) for an in-flight schema
    /// operation on this session, then claims the single user-query slot.
    async fn begin_query_slot_after_schema_wait(
        &self,
        session: &Arc<ActiveSession>,
        query_id: &str,
    ) -> Result<(CancelFlag, ActiveQueryGuard), AppError> {
        if !session.healthy.load(Ordering::SeqCst) {
            return Err(connection_unhealthy_error(session, "querying"));
        }
        ensure_no_user_query(session)?;
        let schema_guard = match tokio::time::timeout(
            SCHEMA_WAIT_TIMEOUT,
            Arc::clone(&session.schema_lock).lock_owned(),
        )
        .await
        {
            Ok(guard) => guard,
            Err(_) => {
                return Err(connection_busy_error(
                    session,
                    "is busy with a schema operation; try again.",
                ))
            }
        };
        let claimed = self.begin_query_slot(session, query_id);
        drop(schema_guard);
        claimed
    }

    /// Claims the session's single execution slot and active-query registry
    /// entry, returning an RAII guard that releases both on drop.
    fn begin_query_slot(
        &self,
        session: &Arc<ActiveSession>,
        query_id: &str,
    ) -> Result<(CancelFlag, ActiveQueryGuard), AppError> {
        let connection_id = &session.info.connection_id;
        if !session.healthy.load(Ordering::SeqCst) {
            return Err(connection_unhealthy_error(session, "querying"));
        }

        let cancel_requested: CancelFlag = Arc::new(AtomicBool::new(false));
        let cancel_handle = match &session.connection {
            ActiveConnection::Postgres(postgres) => CancelHandle::Postgres {
                cancel_token: postgres.cancel_token.clone(),
                tls: postgres.tls.clone(),
            },
            ActiveConnection::Sqlite(sqlite) => CancelHandle::Sqlite {
                interrupt_handle: Arc::clone(&sqlite.interrupt_handle),
            },
        };

        {
            let mut registry = lock(&self.active_queries, "active queries")?;
            if registry.contains_key(query_id) {
                return Err(AppError::invalid_request(format!(
                    "Query '{query_id}' is already active."
                )));
            }
            let mut busy = lock(&session.busy_query, "connection query slot")?;
            if busy.is_some() {
                return Err(connection_busy_error(
                    session,
                    "already has an in-flight query.",
                ));
            }
            *busy = Some(query_id.to_owned());
            registry.insert(
                query_id.to_owned(),
                ActiveQuery {
                    connection_id: connection_id.clone(),
                    cancel_requested: Arc::clone(&cancel_requested),
                    cancel_handle,
                },
            );
        }

        let guard = ActiveQueryGuard {
            registry: Arc::clone(&self.active_queries),
            session: Arc::clone(session),
            query_id: query_id.to_owned(),
        };
        Ok((cancel_requested, guard))
    }

    /// Streams a query result directly to disk in CSV / JSON / JSONL format,
    /// using the connection's configured default database.
    pub async fn export_query(
        &self,
        connection_id: ConnectionId,
        sql: String,
        format: ExportFormat,
        destination_path: String,
        query_id: QueryId,
    ) -> Result<QueryExportResult, AppError> {
        self.export_query_in_database(
            connection_id,
            None,
            sql,
            format,
            destination_path,
            query_id,
        )
        .await
    }

    /// Streams a query result directly to disk in CSV / JSON / JSONL format
    /// against an explicit database (defaulting to the connection default).
    /// The export is registered as an active query so `query_cancel(query_id)`
    /// cancels it; partial files are never left behind on failure or cancel.
    #[allow(clippy::too_many_arguments)]
    pub async fn export_query_in_database(
        &self,
        connection_id: ConnectionId,
        database_name: Option<String>,
        sql: String,
        format: ExportFormat,
        destination_path: String,
        query_id: QueryId,
    ) -> Result<QueryExportResult, AppError> {
        if query_id.trim().is_empty() {
            return Err(AppError::invalid_request("queryId must not be empty."));
        }
        if destination_path.trim().is_empty() {
            return Err(AppError::invalid_request(
                "Export destination path must not be empty.",
            ));
        }
        if sql.trim().is_empty() {
            return Err(AppError::invalid_request(
                "SQL must contain a statement.",
            ));
        }

        let destination = PathBuf::from(&destination_path);
        let temp_path = temporary_export_path(&destination)?;
        let temp_guard = TempExportGuard::new(temp_path);
        let started = Instant::now();
        let session = self
            .session_for(&connection_id, database_name.as_deref())
            .await?;
        let (cancel_requested, guard) = self
            .begin_query_slot_after_schema_wait(&session, &query_id)
            .await?;

        let result = match &session.connection {
            ActiveConnection::Postgres(postgres) => {
                crate::db::postgres::export::export_query(
                    &postgres.client,
                    &postgres.cancel_token,
                    &postgres.tls,
                    sql,
                    format,
                    temp_guard.path(),
                    cancel_requested,
                )
                .await
            }
            ActiveConnection::Sqlite(sqlite) => {
                crate::db::sqlite::export::export_query(
                    Arc::clone(&sqlite.connection),
                    Arc::clone(&sqlite.interrupt_handle),
                    sql,
                    format,
                    temp_guard.path().to_path_buf(),
                    cancel_requested,
                )
                .await
            }
        };
        let duration_ms = elapsed_ms(started);

        match result {
            Ok(outcome) => {
                if !outcome.connection_healthy {
                    session.healthy.store(false, Ordering::SeqCst);
                }
                if outcome.canceled {
                    drop(guard);
                    drop(temp_guard);
                    if !outcome.connection_healthy {
                        self.invalidate_session(&session);
                    }
                    return Ok(QueryExportResult {
                        query_id,
                        format,
                        destination_path,
                        rows_exported: outcome.rows_exported,
                        bytes_written: 0,
                        duration_ms,
                        canceled: true,
                    });
                }
                let publish_result = temp_guard.publish(&destination);
                drop(guard);
                if !outcome.connection_healthy {
                    self.invalidate_session(&session);
                }
                publish_result?;
                Ok(QueryExportResult {
                    query_id,
                    format,
                    destination_path,
                    rows_exported: outcome.rows_exported,
                    bytes_written: outcome.bytes_written,
                    duration_ms,
                    canceled: false,
                })
            }
            Err(error) => {
                drop(guard);
                drop(temp_guard);
                Err(error)
            }
        }
    }

    /// Cancels every in-flight query and closes all live sessions. Called on
    /// window close and application exit; safe to call more than once.
    pub fn shutdown(&self) {
        let queries: Vec<ActiveQuery> = {
            let mut registry = self
                .active_queries
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            registry.drain().map(|(_, query)| query).collect()
        };
        for query in &queries {
            query.request_cancel_sync();
        }

        let (sessions, monitors): (Vec<Arc<ActiveSession>>, Vec<Arc<ActiveSession>>) = {
            let mut active = self
                .active
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let sessions = active.drain().map(|(_, session)| session).collect();
            let mut monitor_map = self
                .monitors
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let monitors = monitor_map.drain().map(|(_, session)| session).collect();
            (sessions, monitors)
        };
        for session in sessions.into_iter().chain(monitors) {
            session.healthy.store(false, Ordering::SeqCst);
            close_session(session);
        }
        let tunnels: Vec<Arc<SshTunnel>> = {
            let mut tunnels = self
                .ssh_tunnels
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            tunnels.drain().map(|(_, entry)| entry.tunnel).collect()
        };
        for tunnel in tunnels {
            tunnel.shutdown();
        }
        self.local_results.clear();
    }

    /// Requests cancellation of an active query. Returns `true` if the query
    /// was found (including repeated cancellation requests), `false` if it is
    /// unknown or already finished. Idempotent and safe to race completion.
    pub async fn cancel_query(&self, query_id: &str) -> Result<bool, AppError> {
        let active = {
            let registry = lock(&self.active_queries, "active queries")?;
            registry.get(query_id).map(|query| {
                (
                    Arc::clone(&query.cancel_requested),
                    query.cancel_handle.clone(),
                )
            })
        };
        let Some((cancel_requested, cancel_handle)) = active else {
            return Ok(false);
        };
        cancel_handle.request_cancel_async(&cancel_requested).await;
        Ok(true)
    }

    /// Starts a query and collects all events through the terminal event.
    /// Useful for tests and non-Tauri callers; the Tauri command uses
    /// `ipc::query_bridge` to forward events to a `Channel`.
    pub async fn execute_query_collect(
        self: &Arc<Self>,
        request: QueryRequest,
    ) -> Result<Vec<QueryEvent>, AppError> {
        let RunningQuery {
            receiver: mut events,
            driver,
            ..
        } = self.start_query_async(request).await?;
        let mut collected = Vec::new();
        while let Some(event) = events.recv().await {
            let terminal = matches!(
                event,
                QueryEvent::Finished { .. } | QueryEvent::Failed { .. }
            );
            collected.push(event);
            if terminal {
                break;
            }
        }
        drop(events);
        driver
            .await
            .map_err(|error| AppError::internal(format!("Query task failed: {error}")))?;
        Ok(collected)
    }

    fn cancel_queries_for_connection(&self, connection_id: &str) -> Result<(), AppError> {
        let queries: Vec<(CancelFlag, CancelHandle)> = {
            let registry = lock(&self.active_queries, "active queries")?;
            registry
                .values()
                .filter(|query| query.connection_id == connection_id)
                .map(|query| {
                    (
                        Arc::clone(&query.cancel_requested),
                        query.cancel_handle.clone(),
                    )
                })
                .collect()
        };
        for (cancel_requested, cancel_handle) in queries {
            cancel_handle.request_cancel_sync(&cancel_requested);
        }
        Ok(())
    }

    fn invalidate_session(&self, session: &Arc<ActiveSession>) {
        let key = SessionKey {
            connection_id: session.info.connection_id.clone(),
            database: session.info.database.clone(),
        };
        let removed = {
            let Ok(mut active) = self.active.lock() else {
                return;
            };
            match active.get(&key) {
                Some(existing) if Arc::ptr_eq(existing, session) => active.remove(&key),
                _ => None,
            }
        };
        if let Some(removed) = removed {
            removed.healthy.store(false, Ordering::SeqCst);
            if let Ok(mut registry) = removed.node_registry.lock() {
                registry.clear();
            }
            removed.connection.shutdown();
            let connection_id = session.info.connection_id.clone();
            self.close_tunnel_if_unused(&connection_id);
        }
    }

    /// Closes the cached SSH tunnel for `connection_id`, if one exists.
    fn close_ssh_tunnel(&self, connection_id: &str) {
        let removed = match self.ssh_tunnels.lock() {
            Ok(mut tunnels) => tunnels.remove(connection_id),
            Err(poisoned) => poisoned.into_inner().remove(connection_id),
        };
        if let Some(entry) = removed {
            entry.tunnel.shutdown();
        }
    }

    fn has_live_session_for(&self, connection_id: &str) -> bool {
        let active = match self.active.lock() {
            Ok(active) => active.keys().any(|key| key.connection_id == connection_id),
            Err(_) => true,
        };
        if active {
            return true;
        }
        match self.monitors.lock() {
            Ok(monitors) => monitors.keys().any(|key| key.connection_id == connection_id),
            Err(_) => true,
        }
    }

    fn close_tunnel_if_unused(&self, connection_id: &str) {
        if !self.has_live_session_for(connection_id) {
            self.close_ssh_tunnel(connection_id);
        }
    }

    fn resolve_ssh_secret(
        &self,
        config: &ConnectionConfig,
        override_secret: Option<&str>,
    ) -> Result<Option<String>, AppError> {
        let Some(ssh) = config.ssh_config() else {
            return Ok(None);
        };
        if !ssh.enabled || matches!(ssh.auth_method, SshAuthMethod::Agent) {
            return Ok(None);
        }
        if let Some(secret) = override_secret {
            return Ok(Some(secret.to_owned()));
        }
        if config.id().trim().is_empty() {
            return Ok(None);
        }
        self.credentials.get_ssh_secret(config.id())
    }

    /// Returns the live cached tunnel for `config`, starting one when needed.
    /// One tunnel is shared by every per-database session for a connection.
    async fn ensure_ssh_tunnel(
        &self,
        config: &ConnectionConfig,
    ) -> Result<Option<Arc<SshTunnel>>, AppError> {
        if !config.ssh_enabled() {
            self.close_ssh_tunnel(config.id());
            return Ok(None);
        }
        let connection_id = config.id().to_owned();
        let fingerprint = tunnel_fingerprint(config);

        let mut stale = None;
        {
            let mut tunnels = lock(&self.ssh_tunnels, "SSH tunnels")?;
            if let Some(existing) = tunnels.get(&connection_id) {
                if existing.tunnel.is_alive() && existing.fingerprint == fingerprint {
                    return Ok(Some(Arc::clone(&existing.tunnel)));
                }
                stale = tunnels.remove(&connection_id).map(|entry| entry.tunnel);
            }
        }
        if let Some(stale) = stale {
            stale.shutdown();
        }

        let _start_guard = self.ssh_tunnel_start_lock.lock().await;
        let mut stale = None;
        {
            let mut tunnels = lock(&self.ssh_tunnels, "SSH tunnels")?;
            if let Some(existing) = tunnels.get(&connection_id) {
                if existing.tunnel.is_alive() && existing.fingerprint == fingerprint {
                    return Ok(Some(Arc::clone(&existing.tunnel)));
                }
                stale = tunnels.remove(&connection_id).map(|entry| entry.tunnel);
            }
        }
        if let Some(stale) = stale {
            stale.shutdown();
        }

        let secret = self.resolve_ssh_secret(config, None)?;
        let tunnel = Arc::new(spawn_ssh_tunnel(config, secret).await?);
        let mut tunnels = lock(&self.ssh_tunnels, "SSH tunnels")?;
        tunnels.insert(
            connection_id,
            ManagedSshTunnel {
                tunnel: Arc::clone(&tunnel),
                fingerprint,
            },
        );
        Ok(Some(tunnel))
    }

    async fn open_session(
        &self,
        config: &ConnectionConfig,
        database_override: Option<&str>,
    ) -> Result<ActiveSession, AppError> {
        match config {
            ConnectionConfig::Sqlite {
                id,
                name,
                path,
                read_only,
                create_if_missing,
                ..
            } => {
                let path_for_open = path.as_str().to_owned();
                let read_only_flag = *read_only;
                let create_if_missing_flag = *create_if_missing;
                let opened = tokio::task::spawn_blocking(move || {
                    open_sqlite(&path_for_open, read_only_flag, create_if_missing_flag)
                })
                .await
                .map_err(|error| {
                    AppError::connection_failed(format!(
                        "SQLite connection task failed to complete: {error}"
                    ))
                })??;

                let info = ConnectionInfo {
                    connection_id: id.clone(),
                    name: name.clone(),
                    driver: DbDriver::Sqlite,
                    database: "main".to_owned(),
                    server_version: format!("SQLite {}", opened.version),
                    read_only: *read_only,
                };
                let interrupt_handle = Arc::new(opened.connection.get_interrupt_handle());
                let session = ActiveConnection::Sqlite(SqliteSession {
                    connection: Arc::new(Mutex::new(opened.connection)),
                    interrupt_handle,
                    path: path.clone(),
                    read_only: *read_only,
                });
                Ok(ActiveSession::new(info, session))
            }
            ConnectionConfig::Postgres {
                id,
                name,
                database,
                read_only,
                ..
            } => {
                let resolved_database = database_override
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| database.clone());
                let mut effective_config = config.clone();
                if let ConnectionConfig::Postgres { database, .. } = &mut effective_config {
                    *database = resolved_database.clone();
                }
                let password = self.credentials.get_password(id)?;
                let tunnel = self.ensure_ssh_tunnel(config).await?;
                let tunnel_port = tunnel.as_ref().map(|tunnel| tunnel.local_port());
                let opened = match open_postgres(
                    &effective_config,
                    password.as_deref(),
                    tunnel_port,
                )
                .await
                {
                    Ok(opened) => opened,
                    Err(error) => {
                        let should_close_tunnel = tunnel.as_ref().is_some_and(|tunnel| {
                            !tunnel.is_alive() || !self.has_live_session_for(id)
                        });
                        if should_close_tunnel {
                            self.close_ssh_tunnel(id);
                        }
                        return Err(error);
                    }
                };
                let info = ConnectionInfo {
                    connection_id: id.clone(),
                    name: name.clone(),
                    driver: DbDriver::Postgres,
                    database: resolved_database,
                    server_version: format!("PostgreSQL {}", opened.server_version),
                    read_only: *read_only,
                };
                let session = ActiveConnection::Postgres(Box::new(PostgresSession {
                    client: Arc::new(opened.client),
                    cancel_token: opened.cancel_token,
                    tls: opened.tls,
                    connection_task: opened.connection_task,
                }));
                Ok(ActiveSession::new(info, session))
            }
        }
    }
}

/// Async wrapper that starts a tunnel on a blocking worker thread.
async fn spawn_ssh_tunnel(
    config: &ConnectionConfig,
    secret: Option<String>,
) -> Result<SshTunnel, AppError> {
    let config = config.clone();
    tokio::task::spawn_blocking(move || {
        let ConnectionConfig::Postgres {
            host,
            port,
            ssh: Some(ssh),
            connect_timeout_ms,
            ..
        } = &config
        else {
            return Err(AppError::invalid_request(
                "SSH tunneling is only available for PostgreSQL connections.",
            ));
        };
        SshTunnel::start(
            ssh,
            host,
            *port,
            *connect_timeout_ms,
            secret.as_deref(),
        )
    })
    .await
    .map_err(|error| {
        AppError::connection_failed(format!("SSH tunnel startup task failed: {error}"))
    })?
}

fn tunnel_fingerprint(config: &ConnectionConfig) -> String {
    let ConnectionConfig::Postgres {
        host,
        port,
        ssh: Some(ssh),
        ..
    } = config
    else {
        return String::new();
    };
    let auth = match ssh.auth_method {
        SshAuthMethod::Key => "key",
        SshAuthMethod::Password => "password",
        SshAuthMethod::Agent => "agent",
    };
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        ssh.host.trim(),
        ssh.port,
        ssh.username.trim(),
        auth,
        ssh.private_key_path.as_deref().unwrap_or(""),
        host.trim(),
        port
    )
}

fn postgres_session_admin_unsupported() -> AppError {
    AppError::new(
        ErrorCode::Unsupported,
        "Live session inspection and backend control are only available for PostgreSQL connections.",
    )
}

fn close_session(session: Arc<ActiveSession>) {
    session.healthy.store(false, Ordering::SeqCst);
    if let Ok(mut registry) = session.node_registry.lock() {
        registry.clear();
    }
    match Arc::try_unwrap(session) {
        Ok(session) => session.connection.close(),
        Err(session) => session.connection.shutdown(),
    }
}

struct ConnectingGuard<'a> {
    manager: &'a ConnectionManager,
    key: SessionKey,
}

impl Drop for ConnectingGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut connecting) = self.manager.connecting.lock() {
            connecting.remove(&self.key);
        }
    }
}

fn default_database_for(config: &ConnectionConfig) -> String {
    match config {
        ConnectionConfig::Postgres { database, .. } => database.clone(),
        ConnectionConfig::Sqlite { .. } => "main".to_owned(),
    }
}

fn resolve_session_database(
    config: &ConnectionConfig,
    requested: Option<&str>,
) -> Result<String, AppError> {
    let requested = requested.map(str::trim).filter(|value| !value.is_empty());
    match config {
        ConnectionConfig::Sqlite { .. } => {
            if let Some(database) = requested {
                if database != "main" {
                    return Err(AppError::invalid_request(
                        "SQLite connections only support the 'main' database.",
                    ));
                }
            }
            Ok("main".to_owned())
        }
        ConnectionConfig::Postgres { database, .. } => {
            Ok(requested.unwrap_or(database).to_owned())
        }
    }
}

fn history_path_in(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(HISTORY_FILE_NAME),
        _ => PathBuf::from(HISTORY_FILE_NAME),
    }
}

fn workspace_path_in(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(WORKSPACE_FILE_NAME),
        _ => PathBuf::from(WORKSPACE_FILE_NAME),
    }
}

fn load_metadata(config_path: &Path) -> Result<BTreeMap<ConnectionId, ConnectionConfig>, AppError> {
    if !config_path.exists() {
        return Ok(BTreeMap::new());
    }

    let raw = fs::read_to_string(config_path).map_err(|error| {
        AppError::storage_failed(format!(
            "Could not read saved connections file '{}': {error}",
            config_path.display()
        ))
    })?;
    let file: ConnectionFile = serde_json::from_str(&raw).map_err(|error| {
        AppError::storage_failed(format!(
            "Saved connections file '{}' is not valid JSON: {error}",
            config_path.display()
        ))
    })?;

    if file.version != CONNECTIONS_FILE_VERSION {
        return Err(AppError::storage_failed(format!(
            "Saved connections file '{}' uses unsupported version {}.",
            config_path.display(),
            file.version
        )));
    }

    let mut metadata = BTreeMap::new();
    for config in file.connections {
        let id = config.id().to_owned();
        if id.trim().is_empty() {
            return Err(AppError::storage_failed(format!(
                "Saved connections file '{}' contains a connection without an id.",
                config_path.display()
            )));
        }
        Uuid::parse_str(&id).map_err(|_| {
            AppError::storage_failed(format!(
                "Saved connections file '{}' contains invalid connection id '{id}' (expected a UUID).",
                config_path.display()
            ))
        })?;
        if metadata.contains_key(&id) {
            return Err(AppError::storage_failed(format!(
                "Saved connections file '{}' contains duplicate connection id '{id}'.",
                config_path.display()
            )));
        }
        config.validate().map_err(|message| {
            AppError::storage_failed(format!(
                "Saved connection '{id}' in '{}' is invalid: {message}",
                config_path.display()
            ))
        })?;
        metadata.insert(id, config);
    }

    Ok(metadata)
}

fn persist_metadata(
    config_path: &Path,
    metadata: &BTreeMap<ConnectionId, ConnectionConfig>,
) -> Result<(), AppError> {
    if let Some(parent) = config_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|error| {
                AppError::storage_failed(format!(
                    "Could not create app config directory '{}': {error}",
                    parent.display()
                ))
            })?;
        }
    }

    let file = ConnectionFile {
        version: CONNECTIONS_FILE_VERSION,
        connections: metadata.values().cloned().collect(),
    };
    let json = serde_json::to_vec_pretty(&file).map_err(|error| {
        AppError::storage_failed(format!("Could not serialize saved connections: {error}"))
    })?;

    let temp_path = config_path.with_extension("json.tmp");
    fs::write(&temp_path, json).map_err(|error| {
        AppError::storage_failed(format!(
            "Could not write saved connections file '{}': {error}",
            temp_path.display()
        ))
    })?;
    if let Err(error) = fs::rename(&temp_path, config_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(AppError::storage_failed(format!(
            "Could not replace saved connections file '{}': {error}",
            config_path.display()
        )));
    }

    Ok(())
}

fn lock<'a, T>(mutex: &'a Mutex<T>, name: &str) -> Result<MutexGuard<'a, T>, AppError> {
    mutex
        .lock()
        .map_err(|_| AppError::internal(format!("The {name} lock was poisoned.")))
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::MemoryCredentialStore;
    use crate::error::ErrorCode;
    use crate::models::{
        CellValue, ConnectionEnvironment, QueryParam, SchemaNodeKind, SslMode,
    };

    fn sqlite_config(id: &str, path: &str, read_only: bool) -> ConnectionConfig {
        ConnectionConfig::Sqlite {
            id: id.to_owned(),
            name: "Local test database".to_owned(),
            path: path.to_owned(),
            read_only,
            create_if_missing: !read_only,
            environment: ConnectionEnvironment::None,
        }
    }

    #[tokio::test]
    async fn sqlite_connect_and_disconnect() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager =
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager");
        let db_path = temp.path().join("phase1.sqlite");
        let db_path = db_path.to_string_lossy().into_owned();

        let saved = manager
            .save_connection(sqlite_config("", &db_path, false), None, None)
            .expect("save connection");
        let id = saved.id().to_owned();
        assert!(
            Uuid::parse_str(&id).is_ok(),
            "save_connection assigns a UUID"
        );
        assert!(
            manager
                .list_connections()
                .expect("list")
                .iter()
                .any(|config| config.id() == id),
            "saved connection is listed"
        );

        let info = manager.connect(&id).await.expect("connect sqlite");
        assert_eq!(info.connection_id, id);
        assert_eq!(info.driver, DbDriver::Sqlite);
        assert!(info.server_version.starts_with("SQLite "));
        assert!(manager.is_connected(&id).expect("is_connected"));
        assert!(std::path::Path::new(&db_path).exists());

        manager.disconnect(&id).expect("disconnect sqlite");
        assert!(!manager.is_connected(&id).expect("is_connected"));

        // Saved metadata remains after disconnecting, and can be reconnected.
        assert_eq!(manager.list_connections().expect("list").len(), 1);
        let second = manager.connect(&id).await.expect("reconnect sqlite");
        assert_eq!(second.driver, DbDriver::Sqlite);
        manager.disconnect(&id).expect("disconnect again");

        // Read-only mode opens the existing file successfully.
        manager
            .save_connection(sqlite_config(&id, &db_path, true), None, None)
            .expect("save read-only");
        let read_only_info = manager.connect(&id).await.expect("connect read-only");
        assert!(read_only_info.read_only);
        let read_only_batch = manager
            .execute_batch_update(crate::models::BatchUpdateRequest {
                connection_id: id.clone(),
                database_name: None,
                schema: None,
                table: "anything".to_owned(),
                pk_columns: vec![],
                rows: vec![],
                inserts: vec![crate::models::RowInsert { values: vec![] }],
                deletes: vec![],
            })
            .await
            .expect_err("read-only connection must reject batch writes");
        assert_eq!(read_only_batch.code, ErrorCode::InvalidRequest);
        assert!(read_only_batch.message.contains("read-only"));
        {
            let active = manager.active.lock().expect("active lock");
            let key = SessionKey {
                connection_id: id.clone(),
                database: "main".to_owned(),
            };
            let session = active.get(&key).expect("active read-only session");
            let ActiveConnection::Sqlite(sqlite) = &session.connection else {
                panic!("expected SQLite session");
            };
            let connection = sqlite.connection.lock().expect("sqlite lock");
            assert!(
                connection
                    .execute("CREATE TABLE should_fail (id INTEGER)", [])
                    .is_err(),
                "read-only SQLite connection must reject writes"
            );
        }
        manager.disconnect(&id).expect("disconnect read-only");
    }

    #[tokio::test]
    async fn postgres_session_admin_commands_reject_sqlite_connections() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let list_error = manager
            .pg_list_sessions(&connection_id, None)
            .await
            .expect_err("pg_list_sessions must reject SQLite connections");
        assert_eq!(list_error.code, ErrorCode::Unsupported);
        assert!(list_error.message.contains("PostgreSQL"));

        let cancel_error = manager
            .pg_cancel_backend(&connection_id, 4242)
            .await
            .expect_err("pg_cancel_backend must reject SQLite connections");
        assert_eq!(cancel_error.code, ErrorCode::Unsupported);
        assert!(cancel_error.message.contains("PostgreSQL"));

        let terminate_error = manager
            .pg_terminate_backend(&connection_id, 4242)
            .await
            .expect_err("pg_terminate_backend must reject SQLite connections");
        assert_eq!(terminate_error.code, ErrorCode::Unsupported);
        assert!(terminate_error.message.contains("PostgreSQL"));

        let unknown_error = manager
            .pg_list_sessions("missing-connection", None)
            .await
            .expect_err("unknown connection must fail cleanly");
        assert_eq!(unknown_error.code, ErrorCode::ConnectionNotFound);
    }

    async fn sqlite_query_manager() -> (tempfile::TempDir, Arc<ConnectionManager>, String) {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        let db_path = temp.path().join("query.sqlite");
        let saved = manager
            .save_connection(sqlite_config("", &db_path.to_string_lossy(), false), None, None)
            .expect("save sqlite connection");
        let id = saved.id().to_owned();
        manager.connect(&id).await.expect("connect sqlite");
        (temp, manager, id)
    }

    fn request(connection_id: &str, sql: &str, row_cap: Option<u32>) -> QueryRequest {
        QueryRequest {
            query_id: Uuid::new_v4().to_string(),
            connection_id: connection_id.to_owned(),
            database_name: None,
            sql: sql.to_owned(),
            row_cap,
            params: None,
            record_history: None,
        }
    }

    #[tokio::test]
    async fn sqlite_streaming_batches_are_contiguous_and_terminal_once() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let req = request(
            &connection_id,
            "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 999) SELECT x FROM cnt",
            Some(1000),
        );
        let events = manager.execute_query_collect(req).await.expect("query");

        assert!(matches!(
            &events[0],
            QueryEvent::Started { columns, .. }
                if columns.len() == 1 && columns[0].name == "x" && columns[0].type_oid.is_none()
        ));

        let mut next_batch_index = 0u64;
        let mut total_rows = 0u64;
        let mut terminal_count = 0usize;
        for event in &events[1..] {
            match event {
                QueryEvent::Batch { batch } => {
                    assert!(!batch.rows.is_empty(), "no empty batches");
                    assert_eq!(batch.batch_index, next_batch_index);
                    next_batch_index += 1;
                    total_rows += batch.rows.len() as u64;
                    for row in &batch.rows {
                        assert_eq!(row.len(), 1);
                    }
                }
                QueryEvent::Finished { stats, .. } => {
                    terminal_count += 1;
                    assert!(events
                        .last()
                        .is_some_and(|event| matches!(event, QueryEvent::Finished { .. })));
                    assert!(!stats.canceled);
                    assert!(!stats.truncated);
                    assert_eq!(stats.rows_returned, 1000);
                    assert_eq!(total_rows, 1000);
                    assert_eq!(stats.row_cap, 1000);
                    assert_eq!(stats.rows_affected, None);
                }
                QueryEvent::Failed { error, .. } => panic!("unexpected failure: {error:?}"),
                QueryEvent::Started { .. } => panic!("started must only appear once"),
            }
        }
        assert_eq!(terminal_count, 1);
        assert_eq!(next_batch_index, 4);
        assert_eq!(events.len(), 1 + 4 + 1);
    }

    #[tokio::test]
    async fn sqlite_non_row_query_reports_started_empty_columns_and_rows_affected() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;

        let create = manager
            .execute_query_collect(request(
                &connection_id,
                "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)",
                None,
            ))
            .await
            .expect("create");
        assert!(matches!(
            &create[0],
            QueryEvent::Started { columns, .. } if columns.is_empty()
        ));
        assert!(matches!(
            create.last(),
            Some(QueryEvent::Finished { stats, .. }) if !stats.truncated && !stats.canceled
        ));

        let insert = manager
            .execute_query_collect(request(
                &connection_id,
                "INSERT INTO items (name) VALUES ('a'), ('b')",
                None,
            ))
            .await
            .expect("insert");
        assert!(matches!(
            insert.last(),
            Some(QueryEvent::Finished { stats, .. }) if stats.rows_affected.as_deref() == Some("2")
        ));

        let select = manager
            .execute_query_collect(request(&connection_id, "SELECT name FROM items", None))
            .await
            .expect("select");
        assert!(matches!(
            select.last(),
            Some(QueryEvent::Finished { stats, .. }) if stats.rows_affected.is_none()
        ));

        let update_returning = manager
            .execute_query_collect(request(
                &connection_id,
                "UPDATE items SET name = upper(name) RETURNING id, name",
                None,
            ))
            .await
            .expect("update returning");
        let returned_rows: usize = update_returning
            .iter()
            .filter_map(|event| match event {
                QueryEvent::Batch { batch } => Some(batch.rows.len()),
                _ => None,
            })
            .sum();
        assert_eq!(returned_rows, 2);
        assert!(matches!(
            update_returning.last(),
            Some(QueryEvent::Finished { stats, .. })
                if stats.rows_affected.as_deref() == Some("2") && stats.rows_returned == 2
        ));
    }

    #[tokio::test]
    async fn sqlite_row_cap_exact_and_cap_plus_one() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let sql = "WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 3) SELECT x FROM cnt";

        let exact = manager
            .execute_query_collect(request(&connection_id, sql, Some(3)))
            .await
            .expect("exact cap");
        let exact_rows: usize = exact
            .iter()
            .filter_map(|event| match event {
                QueryEvent::Batch { batch } => Some(batch.rows.len()),
                _ => None,
            })
            .sum();
        assert_eq!(exact_rows, 3);
        assert!(matches!(
            exact.last(),
            Some(QueryEvent::Finished { stats, .. })
                if !stats.truncated && !stats.canceled && stats.rows_returned == 3
        ));

        let truncated = manager
            .execute_query_collect(request(&connection_id, sql, Some(2)))
            .await
            .expect("cap + 1");
        let truncated_rows: Vec<Vec<crate::models::CellValue>> = truncated
            .iter()
            .filter_map(|event| match event {
                QueryEvent::Batch { batch } => Some(batch.rows.clone()),
                _ => None,
            })
            .flatten()
            .collect();
        assert_eq!(truncated_rows.len(), 2);
        assert!(matches!(
            truncated.last(),
            Some(QueryEvent::Finished { stats, .. })
                if stats.truncated
                    && !stats.canceled
                    && stats.rows_returned == 2
                    && stats.rows_affected.is_none()
        ));

        // The connection remains usable after the row-cap interrupt.
        let next = manager
            .execute_query_collect(request(&connection_id, "SELECT 42", None))
            .await
            .expect("query after truncation");
        assert!(matches!(
            next.last(),
            Some(QueryEvent::Finished { stats, .. }) if !stats.truncated && !stats.canceled
        ));
    }

    #[tokio::test]
    async fn sqlite_parameterized_queries_bind_losslessly_and_ignore_literals_and_comments() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let quoted_text = "O'Brien \"quoted\" value";
        let req = QueryRequest {
            query_id: Uuid::new_v4().to_string(),
            connection_id: connection_id.clone(),
            database_name: None,
            sql: "SELECT :big AS big, :nothing AS null_value, :quoted AS quoted, $1 AS pos, \
                  ':big' AS literal, ':ignored' AS ignored_literal, \
                  /* :block_ignored */ ':quoted' AS block_literal, \
                  :big AS repeated -- :ignored\n"
                .to_owned(),
            row_cap: None,
            record_history: None,
            params: Some(vec![
                QueryParam {
                    name: ":big".to_owned(),
                    value: CellValue::I64(i64::MAX.to_string()),
                },
                QueryParam {
                    name: ":nothing".to_owned(),
                    value: CellValue::Null,
                },
                QueryParam {
                    name: ":quoted".to_owned(),
                    value: CellValue::Text(quoted_text.to_owned()),
                },
                QueryParam {
                    name: "$1".to_owned(),
                    value: CellValue::Text("positional 'quoted'".to_owned()),
                },
            ]),
        };
        let events = manager.execute_query_collect(req).await.expect("query");
        assert!(
            matches!(events.last(), Some(QueryEvent::Finished { .. })),
            "unexpected query events: {events:?}"
        );
        let rows = collected_rows(&events);
        assert_eq!(
            rows,
            vec![vec![
                CellValue::I64(i64::MAX.to_string()),
                CellValue::Null,
                CellValue::Text(quoted_text.to_owned()),
                CellValue::Text("positional 'quoted'".to_owned()),
                CellValue::Text(":big".to_owned()),
                CellValue::Text(":ignored".to_owned()),
                CellValue::Text(":quoted".to_owned()),
                CellValue::I64(i64::MAX.to_string()),
            ]]
        );

        // Missing bindings are rejected before the query is accepted.
        let missing_with_empty = QueryRequest {
            query_id: Uuid::new_v4().to_string(),
            connection_id,
            database_name: None,
            sql: "SELECT :big".to_owned(),
            row_cap: None,
            params: Some(vec![]),
            record_history: None,
        };
        let error = manager
            .start_query(missing_with_empty)
            .err()
            .expect("missing param must fail");
        assert_eq!(error.code, ErrorCode::InvalidRequest);
        assert!(error.message.contains("Missing value for parameter :big"));
    }

    #[tokio::test]
    async fn sqlite_multi_statement_and_empty_sql_are_rejected() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;

        for sql in [
            "SELECT 1; SELECT 2",
            "SELECT 1; garbage",
            "",
            "   -- only comment",
        ] {
            let events = manager
                .execute_query_collect(request(&connection_id, sql, None))
                .await
                .expect("accepted request");
            assert_eq!(events.len(), 1, "only terminal event for {sql:?}");
            match &events[0] {
                QueryEvent::Failed { error, .. } => {
                    assert_eq!(
                        error.code,
                        crate::error::ErrorCode::InvalidRequest,
                        "{sql:?}"
                    );
                }
                other => panic!("expected Failed for {sql:?}, got {other:?}"),
            }
        }

        for sql in [
            "SELECT 1; -- trailing comment",
            "SELECT 1;",
            "SELECT 1 /* trailing ; comment */;",
        ] {
            let events = manager
                .execute_query_collect(request(&connection_id, sql, None))
                .await
                .expect("valid single statement");
            assert!(matches!(
                events.last(),
                Some(QueryEvent::Finished { stats, .. }) if !stats.canceled && !stats.truncated
            ));
        }
    }

    #[tokio::test]
    async fn sqlite_cancellation_and_connection_busy() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let long_req = request(
            &connection_id,
            "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000000) SELECT sum(x) FROM cnt",
            None,
        );
        let query_id = long_req.query_id.clone();

        let task = {
            let manager = Arc::clone(&manager);
            tokio::spawn(async move { manager.execute_query_collect(long_req).await })
        };

        // Wait for the query to be accepted and give the driver time to start stepping.
        for _ in 0..1_000 {
            if manager.is_query_active(&query_id).expect("registry") {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(manager.is_query_active(&query_id).expect("registry"));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        // A second query on the same connection is rejected with connectionBusy.
        let busy_error = manager
            .start_query(request(&connection_id, "SELECT 1", None))
            .err()
            .expect("second query must be rejected");
        assert_eq!(busy_error.code, crate::error::ErrorCode::ConnectionBusy);

        assert!(manager.cancel_query(&query_id).await.expect("cancel"));
        let events = task.await.expect("join").expect("query result");
        assert!(matches!(
            events.last(),
            Some(QueryEvent::Finished { stats, .. })
                if stats.canceled
                    && !stats.truncated
                    && stats.rows_affected.is_none()
                    && stats.rows_returned == 0
        ));

        // Cancellation is idempotent and returns false after completion.
        assert!(!manager
            .cancel_query(&query_id)
            .await
            .expect("cancel after finish"));
        assert!(!manager.is_query_active(&query_id).expect("registry"));

        // The same connection remains usable after cancellation.
        let follow_up = manager
            .execute_query_collect(request(&connection_id, "SELECT 1 + 1", None))
            .await
            .expect("follow-up");
        assert!(matches!(
            follow_up.last(),
            Some(QueryEvent::Finished { stats, .. }) if !stats.canceled && !stats.truncated
        ));
    }

    #[tokio::test]
    async fn shutdown_cancels_active_queries_and_closes_sessions() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let long_request = request(
            &connection_id,
            "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000000) SELECT sum(x) FROM cnt",
            None,
        );
        let query_id = long_request.query_id.clone();
        let RunningQuery {
            receiver: mut events,
            driver,
            ..
        } = manager.start_query(long_request).expect("start long query");

        assert!(manager.is_query_active(&query_id).expect("registry"));
        assert!(manager.is_connected(&connection_id).expect("connected"));
        manager.shutdown();
        assert!(!manager.is_query_active(&query_id).expect("registry"));
        assert!(!manager.is_connected(&connection_id).expect("connected"));
        manager.shutdown();

        let terminal = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            async {
                while let Some(event) = events.recv().await {
                    if matches!(
                        event,
                        QueryEvent::Finished { .. } | QueryEvent::Failed { .. }
                    ) {
                        return event;
                    }
                }
                panic!("query channel closed without a terminal event");
            },
        )
        .await
        .expect("shutdown cancellation timeout");
        assert!(matches!(
            terminal,
            QueryEvent::Finished { stats, .. } if stats.canceled
        ));
        drop(events);
        driver.await.expect("driver task");
    }

    #[tokio::test]
    async fn sqlite_row_cap_zero_is_rejected_before_acceptance() {
        let (_temp, manager, connection_id) = sqlite_query_manager().await;
        let error = manager
            .start_query(request(&connection_id, "SELECT 1", Some(0)))
            .err()
            .expect("rowCap 0");
        assert_eq!(error.code, crate::error::ErrorCode::InvalidRequest);
    }

    fn create_sqlite_schema(path: &std::path::Path) {
        let connection = rusqlite::Connection::open(path).expect("open schema database");
        connection
            .execute_batch(
                "CREATE TABLE users (
                     id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
                     email TEXT NOT NULL,
                     age INTEGER,
                     note
                 );
                 CREATE INDEX idx_users_age ON users(age);
                 CREATE VIEW active_users AS SELECT id, email FROM users;
                 CREATE TRIGGER trg_users_insert AFTER INSERT ON users
                 BEGIN
                     UPDATE users SET age = COALESCE(age, 0) WHERE id = NEW.id;
                 END;",
            )
            .expect("create schema objects");
    }

    async fn sqlite_schema_manager() -> (tempfile::TempDir, Arc<ConnectionManager>, String) {
        let temp = tempfile::tempdir().expect("tempdir");
        let db_path = temp.path().join("schema.sqlite");
        create_sqlite_schema(&db_path);
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        let saved = manager
            .save_connection(sqlite_config("", &db_path.to_string_lossy(), false), None, None)
            .expect("save sqlite connection");
        let id = saved.id().to_owned();
        manager.connect(&id).await.expect("connect sqlite");
        (temp, manager, id)
    }

    fn node_named<'a>(nodes: &'a [SchemaNode], name: &str) -> &'a SchemaNode {
        nodes
            .iter()
            .find(|node| node.name == name)
            .unwrap_or_else(|| panic!("missing node '{name}' in {nodes:?}"))
    }

    #[tokio::test]
    async fn sqlite_schema_tree_hierarchy_columns_and_stable_ids() {
        let (_temp, manager, id) = sqlite_schema_manager().await;

        let roots = manager.schema_get_roots(&id).await.expect("roots");
        assert_eq!(roots.len(), 1);
        let root = &roots[0];
        assert_eq!(root.kind, SchemaNodeKind::Database);
        assert_eq!(root.name, "main");
        assert_eq!(root.parent_id, None);
        assert_eq!(root.detail, None);
        assert!(root.expandable);
        assert_eq!(
            manager.schema_get_roots(&id).await.expect("roots again")[0].id,
            root.id
        );

        let root_children = manager
            .schema_get_children(&id, &root.id)
            .await
            .expect("root children");
        assert_eq!(
            root_children
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Tables", "Views"]
        );
        for child in &root_children {
            assert_eq!(child.kind, SchemaNodeKind::Folder);
            assert_eq!(child.parent_id.as_deref(), Some(root.id.as_str()));
            assert!(child.expandable);
        }
        assert_eq!(
            manager
                .schema_get_children(&id, &root.id)
                .await
                .expect("root children again")
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>(),
            root_children
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>()
        );

        let tables_folder = node_named(&root_children, "Tables");
        let views_folder = node_named(&root_children, "Views");

        let tables = manager
            .schema_get_children(&id, &tables_folder.id)
            .await
            .expect("tables");
        assert_eq!(
            tables
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["users"],
            "internal sqlite_* tables are excluded"
        );
        let table = &tables[0];
        assert_eq!(table.kind, SchemaNodeKind::Table);
        assert_eq!(table.parent_id.as_deref(), Some(tables_folder.id.as_str()));
        assert!(table.expandable);
        assert_eq!(
            manager
                .schema_get_children(&id, &tables_folder.id)
                .await
                .expect("tables again")[0]
                .id,
            table.id
        );

        let views = manager
            .schema_get_children(&id, &views_folder.id)
            .await
            .expect("views");
        assert_eq!(
            views
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["active_users"]
        );
        let view = &views[0];
        assert_eq!(view.kind, SchemaNodeKind::View);
        assert!(view.expandable);

        let table_folders = manager
            .schema_get_children(&id, &table.id)
            .await
            .expect("table folders");
        assert_eq!(
            table_folders
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Columns", "Indexes", "Triggers"]
        );
        for folder in &table_folders {
            assert_eq!(folder.kind, SchemaNodeKind::Folder);
            assert_eq!(folder.parent_id.as_deref(), Some(table.id.as_str()));
            assert!(folder.expandable);
        }
        assert_eq!(
            manager
                .schema_get_children(&id, &table.id)
                .await
                .expect("table folders again")
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>(),
            table_folders
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>()
        );

        let table_columns_folder = node_named(&table_folders, "Columns");
        let table_indexes_folder = node_named(&table_folders, "Indexes");
        let table_triggers_folder = node_named(&table_folders, "Triggers");

        let column_nodes = manager
            .schema_get_children(&id, &table_columns_folder.id)
            .await
            .expect("column nodes");
        assert_eq!(
            column_nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "email", "age", "note"]
        );
        for column in &column_nodes {
            assert_eq!(column.kind, SchemaNodeKind::Column);
            assert_eq!(
                column.parent_id.as_deref(),
                Some(table_columns_folder.id.as_str())
            );
            assert!(!column.expandable);
        }
        assert_eq!(
            column_nodes[0].detail.as_deref(),
            Some("INTEGER NOT NULL PK")
        );
        assert_eq!(column_nodes[1].detail.as_deref(), Some("TEXT NOT NULL"));
        assert_eq!(column_nodes[2].detail.as_deref(), Some("INTEGER"));
        assert_eq!(column_nodes[3].detail, None);
        assert_eq!(
            manager
                .schema_get_children(&id, &table_columns_folder.id)
                .await
                .expect("column nodes again")
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>(),
            column_nodes
                .iter()
                .map(|node| node.id.clone())
                .collect::<Vec<_>>()
        );

        let index_nodes = manager
            .schema_get_children(&id, &table_indexes_folder.id)
            .await
            .expect("index nodes");
        assert_eq!(
            index_nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["idx_users_age"]
        );
        assert_eq!(index_nodes[0].kind, SchemaNodeKind::Index);
        assert!(!index_nodes[0].expandable);
        assert_eq!(
            manager
                .schema_get_children(&id, &table_indexes_folder.id)
                .await
                .expect("index nodes again")[0]
                .id,
            index_nodes[0].id
        );

        let trigger_nodes = manager
            .schema_get_children(&id, &table_triggers_folder.id)
            .await
            .expect("trigger nodes");
        assert_eq!(
            trigger_nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["trg_users_insert"]
        );
        assert_eq!(trigger_nodes[0].kind, SchemaNodeKind::Trigger);
        assert!(!trigger_nodes[0].expandable);
        assert_eq!(
            manager
                .schema_get_children(&id, &table_triggers_folder.id)
                .await
                .expect("trigger nodes again")[0]
                .id,
            trigger_nodes[0].id
        );

        let columns = manager
            .schema_get_columns(&id, &table.id)
            .await
            .expect("table columns");
        assert_eq!(columns.len(), 4);
        assert_eq!(columns[0].name, "id");
        assert_eq!(columns[0].type_name, "INTEGER");
        assert_eq!(columns[0].type_oid, None);
        assert_eq!(columns[0].nullable, Some(false));
        assert!(columns[0].primary_key);
        assert_eq!(columns[1].name, "email");
        assert_eq!(columns[1].type_name, "TEXT");
        assert_eq!(columns[1].nullable, Some(false));
        assert!(!columns[1].primary_key);
        assert_eq!(columns[2].name, "age");
        assert_eq!(columns[2].type_name, "INTEGER");
        assert_eq!(columns[2].nullable, Some(true));
        assert!(!columns[2].primary_key);
        assert_eq!(columns[3].name, "note");
        assert_eq!(columns[3].type_name, "");
        assert_eq!(columns[3].type_oid, None);
        assert_eq!(columns[3].nullable, Some(true));
        assert!(!columns[3].primary_key);

        let view_columns = manager
            .schema_get_columns(&id, &view.id)
            .await
            .expect("view columns");
        assert_eq!(
            view_columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "email"]
        );
        assert!(view_columns.iter().all(|column| column.type_oid.is_none()));

        let view_folders = manager
            .schema_get_children(&id, &view.id)
            .await
            .expect("view folders");
        assert_eq!(
            view_folders
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Columns", "Indexes", "Triggers"]
        );
    }

    #[tokio::test]
    async fn sqlite_schema_validates_node_ids_kinds_and_connections() {
        let (temp, manager, id) = sqlite_schema_manager().await;

        let second_path = temp.path().join("second.sqlite");
        let second_connection = manager
            .save_connection(
                sqlite_config("", &second_path.to_string_lossy(), false),
                None,
                None,
            )
            .expect("save second sqlite");
        let second_id = second_connection.id().to_owned();
        manager.connect(&second_id).await.expect("connect second");

        let roots = manager.schema_get_roots(&id).await.expect("roots");
        let root = &roots[0];
        let root_children = manager
            .schema_get_children(&id, &root.id)
            .await
            .expect("root children");
        let tables_folder = node_named(&root_children, "Tables");
        let tables = manager
            .schema_get_children(&id, &tables_folder.id)
            .await
            .expect("tables");
        let table = &tables[0];
        let table_folders = manager
            .schema_get_children(&id, &table.id)
            .await
            .expect("table folders");
        let columns_folder = node_named(&table_folders, "Columns");
        let indexes_folder = node_named(&table_folders, "Indexes");
        let column_nodes = manager
            .schema_get_children(&id, &columns_folder.id)
            .await
            .expect("column nodes");
        let index_nodes = manager
            .schema_get_children(&id, &indexes_folder.id)
            .await
            .expect("index nodes");

        let unknown_children = manager
            .schema_get_children(&id, "not-a-node")
            .await
            .expect_err("unknown node");
        assert_eq!(unknown_children.code, ErrorCode::InvalidRequest);
        let unknown_columns = manager
            .schema_get_columns(&id, "not-a-node")
            .await
            .expect_err("unknown node columns");
        assert_eq!(unknown_columns.code, ErrorCode::InvalidRequest);

        for (connection_id, node_id) in [
            (&id, &root.id),
            (&id, &tables_folder.id),
            (&id, &columns_folder.id),
            (&id, &index_nodes[0].id),
        ] {
            let error = manager
                .schema_get_columns(connection_id, node_id)
                .await
                .expect_err("wrong node kind for columns");
            assert_eq!(error.code, ErrorCode::InvalidRequest);
        }

        for node in [&column_nodes[0], &index_nodes[0]] {
            let error = manager
                .schema_get_children(&id, &node.id)
                .await
                .expect_err("leaf has no children");
            assert_eq!(error.code, ErrorCode::InvalidRequest);
        }

        let cross_children = manager
            .schema_get_children(&second_id, &root.id)
            .await
            .expect_err("cross-connection node");
        assert_eq!(cross_children.code, ErrorCode::InvalidRequest);
        let cross_columns = manager
            .schema_get_columns(&second_id, &table.id)
            .await
            .expect_err("cross-connection node columns");
        assert_eq!(cross_columns.code, ErrorCode::InvalidRequest);

        let missing = manager
            .schema_get_roots("missing-connection")
            .await
            .expect_err("missing connection");
        assert_eq!(missing.code, ErrorCode::ConnectionNotFound);
        let missing_children = manager
            .schema_get_children("missing-connection", &root.id)
            .await
            .expect_err("missing connection children");
        assert_eq!(missing_children.code, ErrorCode::ConnectionNotFound);
        let missing_columns = manager
            .schema_get_columns("missing-connection", &table.id)
            .await
            .expect_err("missing connection columns");
        assert_eq!(missing_columns.code, ErrorCode::ConnectionNotFound);

        let old_root_id = root.id.clone();
        manager.disconnect(&id).expect("disconnect");
        let disconnected = manager
            .schema_get_roots(&id)
            .await
            .expect_err("disconnected connection");
        assert_eq!(disconnected.code, ErrorCode::ConnectionNotFound);
        manager.connect(&id).await.expect("reconnect");
        let stale = manager
            .schema_get_children(&id, &old_root_id)
            .await
            .expect_err("old session node id must not resolve");
        assert_eq!(stale.code, ErrorCode::InvalidRequest);
    }

    #[tokio::test]
    async fn sqlite_schema_reports_missing_relation_and_connection_busy() {
        let (_temp, manager, id) = sqlite_schema_manager().await;

        let root = manager
            .schema_get_roots(&id)
            .await
            .expect("roots")
            .remove(0);
        let root_children = manager
            .schema_get_children(&id, &root.id)
            .await
            .expect("root children");
        let tables_folder = node_named(&root_children, "Tables");
        let table = manager
            .schema_get_children(&id, &tables_folder.id)
            .await
            .expect("tables")
            .remove(0);
        let table_folders = manager
            .schema_get_children(&id, &table.id)
            .await
            .expect("table folders");
        let columns_folder = node_named(&table_folders, "Columns").clone();

        let drop_events = manager
            .execute_query_collect(request(&id, "DROP TABLE users", None))
            .await
            .expect("drop table");
        assert!(matches!(
            drop_events.last(),
            Some(QueryEvent::Finished { stats, .. }) if !stats.canceled && !stats.truncated
        ));

        let dropped_columns = manager
            .schema_get_columns(&id, &table.id)
            .await
            .expect_err("dropped table columns");
        assert_eq!(dropped_columns.code, ErrorCode::SchemaFailed);
        let dropped_children = manager
            .schema_get_children(&id, &columns_folder.id)
            .await
            .expect_err("dropped table folders");
        assert_eq!(dropped_children.code, ErrorCode::SchemaFailed);

        let long_request = request(
            &id,
            "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000000) SELECT sum(x) FROM cnt",
            None,
        );
        let query_id = long_request.query_id.clone();
        let RunningQuery {
            receiver: mut events,
            driver,
            ..
        } = manager.start_query(long_request).expect("start long query");

        let busy_roots = manager.schema_get_roots(&id).await.expect_err("busy roots");
        assert_eq!(busy_roots.code, ErrorCode::ConnectionBusy);
        let busy_children = manager
            .schema_get_children(&id, &root.id)
            .await
            .expect_err("busy children");
        assert_eq!(busy_children.code, ErrorCode::ConnectionBusy);
        let busy_columns = manager
            .schema_get_columns(&id, &table.id)
            .await
            .expect_err("busy columns");
        assert_eq!(busy_columns.code, ErrorCode::ConnectionBusy);

        assert!(manager.cancel_query(&query_id).await.expect("cancel"));
        while let Some(event) = events.recv().await {
            if matches!(
                event,
                QueryEvent::Finished { .. } | QueryEvent::Failed { .. }
            ) {
                break;
            }
        }
        drop(events);
        driver.await.expect("driver task");

        // Once the query finishes, schema introspection works again.
        let roots_after = manager
            .schema_get_roots(&id)
            .await
            .expect("roots after busy");
        assert_eq!(roots_after.len(), 1);
    }

    #[tokio::test]
    async fn sqlite_schema_get_ddl_returns_stored_ddl_and_validates_node_ids() {
        let (_temp, manager, id) = sqlite_schema_manager().await;

        let root = manager
            .schema_get_roots(&id)
            .await
            .expect("roots")
            .remove(0);
        let root_children = manager
            .schema_get_children(&id, &root.id)
            .await
            .expect("root children");
        let tables_folder = node_named(&root_children, "Tables").clone();
        let views_folder = node_named(&root_children, "Views").clone();
        let table = node_named(
            &manager
                .schema_get_children(&id, &tables_folder.id)
                .await
                .expect("tables"),
            "users",
        )
        .clone();
        let view = node_named(
            &manager
                .schema_get_children(&id, &views_folder.id)
                .await
                .expect("views"),
            "active_users",
        )
        .clone();
        let table_folders = manager
            .schema_get_children(&id, &table.id)
            .await
            .expect("table folders");
        let columns_folder = node_named(&table_folders, "Columns").clone();
        let indexes_folder = node_named(&table_folders, "Indexes").clone();
        let triggers_folder = node_named(&table_folders, "Triggers").clone();
        let column_nodes = manager
            .schema_get_children(&id, &columns_folder.id)
            .await
            .expect("column nodes");
        let index_node = node_named(
            &manager
                .schema_get_children(&id, &indexes_folder.id)
                .await
                .expect("index nodes"),
            "idx_users_age",
        )
        .clone();
        let trigger_node = node_named(
            &manager
                .schema_get_children(&id, &triggers_folder.id)
                .await
                .expect("trigger nodes"),
            "trg_users_insert",
        )
        .clone();

        let table_ddl = manager
            .schema_get_ddl(&id, &table.id)
            .await
            .expect("table ddl");
        assert!(table_ddl.contains("CREATE TABLE users"));
        assert!(table_ddl.contains("email TEXT NOT NULL"));
        assert_eq!(
            table_ddl,
            manager
                .schema_get_ddl_in(&id, Some("main"), &table.id)
                .await
                .expect("table ddl in main")
        );

        let view_ddl = manager
            .schema_get_ddl(&id, &view.id)
            .await
            .expect("view ddl");
        assert!(view_ddl.contains("CREATE VIEW active_users AS SELECT id, email FROM users"));

        let index_ddl = manager
            .schema_get_ddl(&id, &index_node.id)
            .await
            .expect("index ddl");
        assert_eq!(
            index_ddl.trim(),
            "CREATE INDEX idx_users_age ON users(age)"
        );

        let trigger_ddl = manager
            .schema_get_ddl(&id, &trigger_node.id)
            .await
            .expect("trigger ddl");
        assert!(trigger_ddl.contains("CREATE TRIGGER trg_users_insert AFTER INSERT ON users"));
        assert!(trigger_ddl.contains(
            "UPDATE users SET age = COALESCE(age, 0) WHERE id = NEW.id;"
        ));

        let invalid = manager
            .schema_get_ddl(&id, "not-a-node")
            .await
            .expect_err("unknown node");
        assert_eq!(invalid.code, ErrorCode::InvalidRequest);
        for wrong_node in [
            &root.id,
            &tables_folder.id,
            &columns_folder.id,
            &column_nodes[0].id,
        ] {
            let error = manager
                .schema_get_ddl(&id, wrong_node)
                .await
                .expect_err("wrong node kind for ddl");
            assert_eq!(error.code, ErrorCode::InvalidRequest);
        }
        let missing_connection = manager
            .schema_get_ddl("missing-connection", &table.id)
            .await
            .expect_err("missing connection ddl");
        assert_eq!(missing_connection.code, ErrorCode::ConnectionNotFound);

        let long_request = request(
            &id,
            "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000000) SELECT sum(x) FROM cnt",
            None,
        );
        let query_id = long_request.query_id.clone();
        let RunningQuery {
            receiver: mut events,
            driver,
            ..
        } = manager.start_query(long_request).expect("start long query");
        let busy = manager
            .schema_get_ddl(&id, &table.id)
            .await
            .expect_err("busy ddl");
        assert_eq!(busy.code, ErrorCode::ConnectionBusy);
        assert!(manager.cancel_query(&query_id).await.expect("cancel"));
        while let Some(event) = events.recv().await {
            if matches!(
                event,
                QueryEvent::Finished { .. } | QueryEvent::Failed { .. }
            ) {
                break;
            }
        }
        drop(events);
        driver.await.expect("driver task");
    }

    #[tokio::test]
    async fn concurrent_schema_operations_serialize_without_connection_busy() {
        let (_temp, manager, id) = sqlite_schema_manager().await;

        let (roots_a, roots_b, info_a, info_b) = tokio::join!(
            manager.schema_get_roots(&id),
            manager.schema_get_roots(&id),
            manager.schema_get_relation_info(&id, None, "users".to_owned()),
            manager.schema_get_relation_info(&id, None, "users".to_owned()),
        );
        assert_eq!(roots_a.expect("first roots").len(), 1);
        assert_eq!(roots_b.expect("second roots").len(), 1);
        assert_eq!(info_a.expect("first relation info").name, "users");
        assert_eq!(info_b.expect("second relation info").name, "users");

        // A schema lookup that arrives while another schema lookup holds the
        // session lock waits for it rather than returning connectionBusy.
        let session = {
            let active = manager.active.lock().expect("active lock");
            active
                .get(&SessionKey {
                    connection_id: id.clone(),
                    database: "main".to_owned(),
                })
                .cloned()
                .expect("sqlite session")
        };
        let held = Arc::clone(&session.schema_lock).lock_owned().await;
        let manager_for_schema = Arc::clone(&manager);
        let id_for_schema = id.clone();
        let pending_schema = tokio::spawn(async move {
            manager_for_schema
                .schema_get_roots(&id_for_schema)
                .await
                .map(|nodes| nodes.len())
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!pending_schema.is_finished());
        drop(held);
        let count = pending_schema
            .await
            .expect("schema task join")
            .expect("schema lookup after wait");
        assert_eq!(count, 1);
        let _ = manager.disconnect(&id);
    }

    #[tokio::test]
    async fn query_waits_briefly_for_in_flight_schema_and_rejects_concurrent_queries() {
        let (_temp, manager, id) = sqlite_schema_manager().await;
        let session = {
            let active = manager.active.lock().expect("active lock");
            active
                .get(&SessionKey {
                    connection_id: id.clone(),
                    database: "main".to_owned(),
                })
                .cloned()
                .expect("sqlite session")
        };

        // Simulate a brief in-flight schema operation holding the session lock.
        let schema_guard = Arc::clone(&session.schema_lock).lock_owned().await;
        let long_request = request(
            &id,
            "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000000) SELECT sum(x) FROM cnt",
            None,
        );
        let query_id = long_request.query_id.clone();
        let manager_task = Arc::clone(&manager);
        let task = tokio::spawn(async move { manager_task.execute_query_collect(long_request).await });

        // The query is queued behind the schema operation instead of failing busy.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!task.is_finished());
        assert!(!manager.is_query_active(&query_id).expect("registry"));

        drop(schema_guard);
        for _ in 0..1_000 {
            if manager.is_query_active(&query_id).expect("registry") {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(manager.is_query_active(&query_id).expect("registry"));

        // A second user query still rejects immediately with connectionBusy,
        // and the message identifies the connection by name rather than UUID.
        let busy = manager
            .start_query(request(&id, "SELECT 1", None))
            .err()
            .expect("second query must be rejected");
        assert_eq!(busy.code, ErrorCode::ConnectionBusy);
        assert!(busy.message.contains("Local test database"));
        assert!(!busy.message.contains(&id));

        assert!(manager.cancel_query(&query_id).await.expect("cancel"));
        let events = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .expect("query timeout")
            .expect("query task join")
            .expect("query result");
        assert!(matches!(
            events.last(),
            Some(QueryEvent::Finished { stats, .. }) if stats.canceled
        ));
        let _ = manager.disconnect(&id);
    }

    fn collected_rows(events: &[QueryEvent]) -> Vec<Vec<crate::models::CellValue>> {
        events
            .iter()
            .filter_map(|event| match event {
                QueryEvent::Batch { batch } => Some(batch.rows.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    #[tokio::test]
    async fn sqlite_relation_info_resolves_kind_columns_and_missing_names() {
        let (_temp, manager, id) = sqlite_query_manager().await;
        for sql in [
            "CREATE TABLE items (id INTEGER NOT NULL PRIMARY KEY, name TEXT NOT NULL, amount INTEGER)",
            "CREATE VIEW items_view AS SELECT id, name FROM items",
        ] {
            let events = manager
                .execute_query_collect(request(&id, sql, None))
                .await
                .expect("ddl");
            assert!(matches!(
                events.last(),
                Some(QueryEvent::Finished { .. })
            ));
        }

        let table = manager
            .schema_get_relation_info(&id, None, "ITEMS".to_owned())
            .await
            .expect("relation info");
        assert_eq!(table.name, "items");
        assert_eq!(table.schema, None);
        assert_eq!(table.kind, SchemaNodeKind::Table);
        assert_eq!(
            table
                .columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "name", "amount"]
        );
        assert!(table.columns[0].primary_key);
        assert!(!table.columns[1].primary_key);

        let view = manager
            .schema_get_relation_info(&id, Some("main".to_owned()), "items_view".to_owned())
            .await
            .expect("view info");
        assert_eq!(view.kind, SchemaNodeKind::View);
        assert_eq!(
            view.columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec!["id", "name"]
        );

        let missing = manager
            .schema_get_relation_info(&id, None, "missing".to_owned())
            .await
            .expect_err("missing relation");
        assert_eq!(missing.code, ErrorCode::SchemaFailed);
        let bad_schema = manager
            .schema_get_relation_info(&id, Some("other".to_owned()), "items".to_owned())
            .await
            .expect_err("attached schema unsupported");
        assert_eq!(bad_schema.code, ErrorCode::SchemaFailed);
        let _ = manager.disconnect(&id);
    }

    #[tokio::test]
    async fn sqlite_foreign_keys_report_referenced_tables_and_columns() {
        let (_temp, manager, id) = sqlite_query_manager().await;
        for sql in [
            "CREATE TABLE parents (tenant_id INTEGER NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (tenant_id, id))",
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, parent_id INTEGER, tenant_id INTEGER, FOREIGN KEY (parent_id, tenant_id) REFERENCES parents(id, tenant_id))",
            "CREATE TABLE notes (id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders(id))",
        ] {
            let events = manager
                .execute_query_collect(request(&id, sql, None))
                .await
                .expect("ddl");
            assert!(matches!(
                events.last(),
                Some(QueryEvent::Finished { .. })
            ));
        }

        let keys = manager
            .schema_get_foreign_keys(&id, None, "ORDERS".to_owned())
            .await
            .expect("foreign keys");
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0].column, "parent_id");
        assert_eq!(keys[0].referenced_schema, None);
        assert_eq!(keys[0].referenced_table, "parents");
        assert_eq!(keys[0].referenced_column, "id");
        assert_eq!(keys[1].column, "tenant_id");
        assert_eq!(keys[1].referenced_table, "parents");
        assert_eq!(keys[1].referenced_column, "tenant_id");

        let from_main = manager
            .schema_get_foreign_keys_in(
                &id,
                Some("main"),
                Some("main".to_owned()),
                "notes".to_owned(),
            )
            .await
            .expect("foreign keys with database and schema");
        assert_eq!(from_main.len(), 1);
        assert_eq!(from_main[0].referenced_table, "orders");
        assert_eq!(from_main[0].referenced_column, "id");

        let missing = manager
            .schema_get_foreign_keys(&id, None, "missing".to_owned())
            .await
            .expect_err("missing relation");
        assert_eq!(missing.code, ErrorCode::SchemaFailed);
        let bad_schema = manager
            .schema_get_foreign_keys(&id, Some("other".to_owned()), "orders".to_owned())
            .await
            .expect_err("attached schema unsupported");
        assert_eq!(bad_schema.code, ErrorCode::SchemaFailed);
        let _ = manager.disconnect(&id);
    }

    #[tokio::test]
    async fn sqlite_batch_update_is_atomic_and_preserves_i64_precision() {
        use crate::models::{
            BatchUpdateRequest, CellValue, RowUpdate, UpdateAssignment,
        };

        let (_temp, manager, id) = sqlite_query_manager().await;
        for sql in [
            "CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, balance INTEGER, note TEXT)",
            "INSERT INTO accounts (id, name, balance, note) VALUES (1, 'one', 1, NULL), (2, 'two', 2, 'keep')",
        ] {
            let events = manager
                .execute_query_collect(request(&id, sql, None))
                .await
                .expect("setup");
            assert!(matches!(events.last(), Some(QueryEvent::Finished { .. })));
        }

        let update = BatchUpdateRequest {
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "accounts".to_owned(),
            pk_columns: vec!["id".to_owned()],
            rows: vec![
                RowUpdate {
                    pk_values: vec![CellValue::I64("1".to_owned())],
                    assignments: vec![
                        UpdateAssignment {
                            column: "name".to_owned(),
                            value: CellValue::Text("one-updated".to_owned()),
                        },
                        UpdateAssignment {
                            column: "balance".to_owned(),
                            value: CellValue::I64("9223372036854775807".to_owned()),
                        },
                        UpdateAssignment {
                            column: "note".to_owned(),
                            value: CellValue::Text("changed".to_owned()),
                        },
                    ],
                },
                RowUpdate {
                    pk_values: vec![CellValue::I64("2".to_owned())],
                    assignments: vec![
                        UpdateAssignment {
                            column: "balance".to_owned(),
                            value: CellValue::I64("-9223372036854775808".to_owned()),
                        },
                        UpdateAssignment {
                            column: "name".to_owned(),
                            value: CellValue::Null,
                        },
                    ],
                },
            ],
            inserts: vec![],
            deletes: vec![],
        };
        let result = manager
            .execute_batch_update(update)
            .await
            .expect("batch update");
        assert_eq!(result.rows_updated, "2");
        assert_eq!(result.rows_inserted, "0");
        assert_eq!(result.rows_deleted, "0");

        let rows = collected_rows(
            &manager
                .execute_query_collect(request(
                    &id,
                    "SELECT id, name, balance, note FROM accounts ORDER BY id",
                    None,
                ))
                .await
                .expect("select after update"),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0][1], CellValue::Text("one-updated".to_owned()));
        assert_eq!(
            rows[0][2],
            CellValue::I64("9223372036854775807".to_owned())
        );
        assert_eq!(rows[0][3], CellValue::Text("changed".to_owned()));
        assert_eq!(rows[1][1], CellValue::Null);
        assert_eq!(
            rows[1][2],
            CellValue::I64("-9223372036854775808".to_owned())
        );
        assert_eq!(rows[1][3], CellValue::Text("keep".to_owned()));

        // A stale/missing PK in the second statement rolls back the first.
        let stale = BatchUpdateRequest {
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "accounts".to_owned(),
            pk_columns: vec!["id".to_owned()],
            rows: vec![
                RowUpdate {
                    pk_values: vec![CellValue::I64("1".to_owned())],
                    assignments: vec![UpdateAssignment {
                        column: "name".to_owned(),
                        value: CellValue::Text("should-roll-back".to_owned()),
                    }],
                },
                RowUpdate {
                    pk_values: vec![CellValue::I64("999".to_owned())],
                    assignments: vec![UpdateAssignment {
                        column: "name".to_owned(),
                        value: CellValue::Text("missing".to_owned()),
                    }],
                },
            ],
            inserts: vec![],
            deletes: vec![],
        };
        let error = manager
            .execute_batch_update(stale)
            .await
            .expect_err("stale pk must fail");
        assert_eq!(error.code, ErrorCode::QueryFailed);
        assert!(error.message.contains("0 rows"));
        let rows = collected_rows(
            &manager
                .execute_query_collect(request(
                    &id,
                    "SELECT name FROM accounts WHERE id = 1",
                    None,
                ))
                .await
                .expect("select after rollback"),
        );
        assert_eq!(rows, vec![vec![CellValue::Text("one-updated".to_owned())]]);

        // A WHERE predicate matching more than one row also rolls back atomically.
        let setup = manager
            .execute_query_collect(request(
                &id,
                "CREATE TABLE dups (id INTEGER PRIMARY KEY, grp TEXT, value TEXT)",
                None,
            ))
            .await
            .expect("create dups");
        assert!(matches!(setup.last(), Some(QueryEvent::Finished { .. })));
        manager
            .execute_query_collect(request(
                &id,
                "INSERT INTO dups (id, grp, value) VALUES (1, 'same', 'a'), (2, 'same', 'b')",
                None,
            ))
            .await
            .expect("insert dups");

        let multi_match = BatchUpdateRequest {
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "dups".to_owned(),
            pk_columns: vec!["grp".to_owned()],
            rows: vec![RowUpdate {
                pk_values: vec![CellValue::Text("same".to_owned())],
                assignments: vec![UpdateAssignment {
                    column: "value".to_owned(),
                    value: CellValue::Text("z".to_owned()),
                }],
            }],
            inserts: vec![],
            deletes: vec![],
        };
        let error = manager
            .execute_batch_update(multi_match)
            .await
            .expect_err("multi-match must fail");
        assert_eq!(error.code, ErrorCode::QueryFailed);
        assert!(error.message.contains("2 rows"));
        let rows = collected_rows(
            &manager
                .execute_query_collect(request(&id, "SELECT value FROM dups ORDER BY id", None))
                .await
                .expect("select dups after rollback"),
        );
        assert_eq!(
            rows,
            vec![
                vec![CellValue::Text("a".to_owned())],
                vec![CellValue::Text("b".to_owned())],
            ]
        );

        // The session slot was released and the connection remains usable.
        let follow_up = manager
            .execute_query_collect(request(&id, "SELECT 1", None))
            .await
            .expect("follow up");
        assert!(matches!(
            follow_up.last(),
            Some(QueryEvent::Finished { stats, .. }) if !stats.canceled && !stats.truncated
        ));
    }

    #[tokio::test]
    async fn sqlite_batch_mixed_insert_update_delete_is_atomic() {
        use crate::models::{
            BatchUpdateRequest, CellValue, InsertValue, RowDelete, RowInsert, RowUpdate,
            UpdateAssignment,
        };

        let (_temp, manager, id) = sqlite_query_manager().await;
        for sql in [
            "CREATE TABLE widgets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, qty INTEGER DEFAULT 7, note TEXT DEFAULT 'auto')",
            "INSERT INTO widgets (id, name, qty, note) VALUES (1, 'alpha', 1, 'keep'), (2, 'beta', 2, 'remove')",
        ] {
            let events = manager
                .execute_query_collect(request(&id, sql, None))
                .await
                .expect("setup widgets");
            assert!(matches!(events.last(), Some(QueryEvent::Finished { .. })));
        }

        let mixed = BatchUpdateRequest {
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "widgets".to_owned(),
            pk_columns: vec!["id".to_owned()],
            rows: vec![RowUpdate {
                pk_values: vec![CellValue::I64("1".to_owned())],
                assignments: vec![UpdateAssignment {
                    column: "name".to_owned(),
                    value: CellValue::Text("alpha-updated".to_owned()),
                }],
            }],
            inserts: vec![RowInsert {
                // id and note are omitted so autoincrement and the DEFAULT apply.
                values: vec![
                    InsertValue {
                        column: "name".to_owned(),
                        value: CellValue::Text("gamma".to_owned()),
                    },
                    InsertValue {
                        column: "qty".to_owned(),
                        value: CellValue::I64("42".to_owned()),
                    },
                ],
            }],
            deletes: vec![RowDelete {
                pk_values: vec![CellValue::I64("2".to_owned())],
            }],
        };
        let result = manager
            .execute_batch_update(mixed)
            .await
            .expect("mixed batch");
        assert_eq!(result.rows_updated, "1");
        assert_eq!(result.rows_inserted, "1");
        assert_eq!(result.rows_deleted, "1");

        let rows = collected_rows(
            &manager
                .execute_query_collect(request(
                    &id,
                    "SELECT id, name, qty, note FROM widgets ORDER BY id",
                    None,
                ))
                .await
                .expect("select after mixed batch"),
        );
        assert_eq!(
            rows,
            vec![
                vec![
                    CellValue::I64("1".to_owned()),
                    CellValue::Text("alpha-updated".to_owned()),
                    CellValue::I64("1".to_owned()),
                    CellValue::Text("keep".to_owned()),
                ],
                vec![
                    CellValue::I64("3".to_owned()),
                    CellValue::Text("gamma".to_owned()),
                    CellValue::I64("42".to_owned()),
                    CellValue::Text("auto".to_owned()),
                ],
            ]
        );

        // A DELETE that matches 0 rows rolls back the whole mixed transaction,
        // including the preceding UPDATE and INSERT statements.
        let rollback = BatchUpdateRequest {
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "widgets".to_owned(),
            pk_columns: vec!["id".to_owned()],
            rows: vec![RowUpdate {
                pk_values: vec![CellValue::I64("1".to_owned())],
                assignments: vec![UpdateAssignment {
                    column: "name".to_owned(),
                    value: CellValue::Text("should-roll-back".to_owned()),
                }],
            }],
            inserts: vec![RowInsert {
                values: vec![InsertValue {
                    column: "name".to_owned(),
                    value: CellValue::Text("delta".to_owned()),
                }],
            }],
            deletes: vec![RowDelete {
                pk_values: vec![CellValue::I64("999".to_owned())],
            }],
        };
        let error = manager
            .execute_batch_update(rollback)
            .await
            .expect_err("missing delete target must roll back");
        assert_eq!(error.code, ErrorCode::QueryFailed);
        assert!(error.message.contains("DELETE"));
        assert!(error.message.contains("0 rows"));

        let rows = collected_rows(
            &manager
                .execute_query_collect(request(
                    &id,
                    "SELECT id, name, qty, note FROM widgets ORDER BY id",
                    None,
                ))
                .await
                .expect("select after rollback"),
        );
        assert_eq!(
            rows,
            vec![
                vec![
                    CellValue::I64("1".to_owned()),
                    CellValue::Text("alpha-updated".to_owned()),
                    CellValue::I64("1".to_owned()),
                    CellValue::Text("keep".to_owned()),
                ],
                vec![
                    CellValue::I64("3".to_owned()),
                    CellValue::Text("gamma".to_owned()),
                    CellValue::I64("42".to_owned()),
                    CellValue::Text("auto".to_owned()),
                ],
            ]
        );

        // An insert with no explicit columns uses DEFAULT VALUES.
        manager
            .execute_query_collect(request(
                &id,
                "CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT DEFAULT 'unnamed')",
                None,
            ))
            .await
            .expect("create tags");
        let default_insert = BatchUpdateRequest {
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "tags".to_owned(),
            pk_columns: vec![],
            rows: vec![],
            inserts: vec![RowInsert { values: vec![] }],
            deletes: vec![],
        };
        let result = manager
            .execute_batch_update(default_insert)
            .await
            .expect("default values insert");
        assert_eq!(result.rows_inserted, "1");
        let rows = collected_rows(
            &manager
                .execute_query_collect(request(&id, "SELECT id, label FROM tags", None))
                .await
                .expect("select tags"),
        );
        assert_eq!(
            rows,
            vec![vec![
                CellValue::I64("1".to_owned()),
                CellValue::Text("unnamed".to_owned()),
            ]]
        );
    }

    #[tokio::test]
    async fn sqlite_queries_are_recorded_in_local_history() {
        let (temp, manager, id) = sqlite_query_manager().await;
        assert!(
            temp.path().join("history.db").exists(),
            "history.db lives in the app config directory"
        );

        manager
            .execute_query_collect(request(&id, "CREATE TABLE notes (id INTEGER, body TEXT)", None))
            .await
            .expect("create table");
        manager
            .execute_query_collect(request(&id, "INSERT INTO notes VALUES (1, 'hello')", None))
            .await
            .expect("insert");
        manager
            .execute_query_collect(request(&id, "SELECT * FROM notes", None))
            .await
            .expect("select");
        let failed = manager
            .execute_query_collect(request(&id, "SELECT * FROM missing_table", None))
            .await
            .expect("failed query is still delivered as events");
        assert!(matches!(failed.last(), Some(QueryEvent::Failed { .. })));

        let entries = manager
            .history_list(None, None, None)
            .expect("list history");
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].sql, "SELECT * FROM missing_table");
        assert_eq!(entries[0].status, HistoryStatus::Failed);
        assert!(entries[0]
            .error_message
            .as_deref()
            .is_some_and(|message| message.contains("missing_table")));
        assert_eq!(entries[0].connection_id, id);
        assert_eq!(
            entries[0].connection_name,
            "Local test database"
        );
        assert_eq!(entries[0].driver, DbDriver::Sqlite);

        assert_eq!(entries[1].sql, "SELECT * FROM notes");
        assert_eq!(entries[1].status, HistoryStatus::Success);
        assert_eq!(entries[1].rows_returned, 1);
        assert_eq!(entries[1].error_message, None);

        let searched = manager
            .history_list(Some("notes"), Some(&id), Some(10))
            .expect("search history");
        assert!(searched.iter().any(|item| item.sql == "SELECT * FROM notes"));

        let removed_id = entries[0].id;
        assert!(manager.history_delete(removed_id).expect("delete"));
        assert_eq!(manager.history_list(None, None, None).expect("list").len(), 3);
        assert_eq!(manager.history_clear(Some(&id)).expect("clear"), 3);
        assert!(manager.history_list(None, None, None).expect("list").is_empty());
    }

    #[tokio::test]
    async fn sqlite_watch_requests_can_skip_history_recording() {
        let (_temp, manager, id) = sqlite_query_manager().await;
        let mut watch_request = request(&id, "SELECT 1", None);
        watch_request.record_history = Some(false);
        manager
            .execute_query_collect(watch_request)
            .await
            .expect("watch query");
        let entries = manager
            .history_list(None, None, None)
            .expect("list history");
        assert!(
            entries.is_empty(),
            "record_history=false must not append to history.db"
        );
    }

    #[tokio::test]
    async fn sqlite_export_streams_past_row_cap_and_cleans_up_cancel() {
        let (temp, manager, id) = sqlite_query_manager().await;
        let destination = temp.path().join("many.csv");
        let result = manager
            .export_query(
                id.clone(),
                "WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 10050) SELECT x FROM cnt".to_owned(),
                ExportFormat::Csv,
                destination.to_string_lossy().into_owned(),
                Uuid::new_v4().to_string(),
            )
            .await
            .expect("export csv");
        assert!(!result.canceled);
        assert_eq!(result.rows_exported, 10_050);
        assert!(result.rows_exported > u64::from(crate::models::query::DEFAULT_ROW_CAP));
        assert_eq!(result.bytes_written, std::fs::metadata(&destination).expect("meta").len());
        let csv = std::fs::read_to_string(&destination).expect("read csv");
        assert_eq!(csv.lines().count(), 10_051);
        assert!(csv.starts_with("x\n1\n2\n"));

        // A failing export removes its partial temp file and never creates the destination.
        let failed_destination = temp.path().join("broken.csv");
        let error = manager
            .export_query(
                id.clone(),
                "SELECT * FROM does_not_exist".to_owned(),
                ExportFormat::Csv,
                failed_destination.to_string_lossy().into_owned(),
                Uuid::new_v4().to_string(),
            )
            .await
            .expect_err("invalid SQL export must fail");
        assert_eq!(error.code, ErrorCode::QueryFailed);
        assert!(!failed_destination.exists());

        // Cancellation via query_cancel removes the partial file and releases the slot.
        let cancelled_destination = temp.path().join("cancelled.jsonl");
        let cancelled_path = cancelled_destination.to_string_lossy().into_owned();
        let query_id = Uuid::new_v4().to_string();
        let export_manager = Arc::clone(&manager);
        let export_id = id.clone();
        let export_query_id = query_id.clone();
        let task = tokio::spawn(async move {
            export_manager
                .export_query(
                    export_id,
                    "WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000000000) SELECT x FROM cnt".to_owned(),
                    ExportFormat::Jsonl,
                    cancelled_path,
                    export_query_id,
                )
                .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        let found = manager.cancel_query(&query_id).await.expect("cancel");
        assert!(found, "export must be registered as an active query");
        let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("export cancel timeout")
            .expect("export task join")
            .expect("export cancel result");
        assert!(outcome.canceled);
        assert!(!cancelled_destination.exists());

        // The connection slot is released and the connection remains usable.
        let follow_up = manager
            .execute_query_collect(request(&id, "SELECT 1", None))
            .await
            .expect("follow up");
        assert!(matches!(follow_up.last(), Some(QueryEvent::Finished { .. })));
    }

    #[tokio::test]
    async fn session_keys_isolate_connection_and_database_and_sqlite_lists_main() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        let pg = ConnectionConfig::Postgres {
            id: String::new(),
            name: "PG".to_owned(),
            host: "localhost".to_owned(),
            port: 5432,
            database: "app".to_owned(),
            username: "postgres".to_owned(),
            ssl_mode: SslMode::Prefer,
            ssl_root_cert_path: None,
            connect_timeout_ms: 5_000,
            environment: ConnectionEnvironment::None,
            read_only: false,
            ssh: None,
        };
        let pg_id = manager
            .save_connection(pg, None, None)
            .expect("save pg")
            .id()
            .to_owned();
        let sqlite = manager
            .save_connection(
                sqlite_config("", "/tmp/dbloon-session-test.sqlite", false),
                None,
                None,
            )
            .expect("save sqlite");
        let sqlite_id = sqlite.id().to_owned();

        // Same connection with different database resolves to distinct keys.
        let pg_default = manager
            .resolve_session_key(&pg_id, None)
            .expect("default key");
        let pg_other = manager
            .resolve_session_key(&pg_id, Some("analytics"))
            .expect("other key");
        assert_eq!(pg_default.database, "app");
        assert_eq!(pg_other.database, "analytics");
        assert_ne!(pg_default, pg_other);

        // Different connections with the same database name are also distinct.
        let other_connection = SessionKey {
            connection_id: "other-connection".to_owned(),
            database: "app".to_owned(),
        };
        assert_ne!(pg_default, other_connection);

        // SQLite always resolves to main and rejects other database names.
        let sqlite_key = manager
            .resolve_session_key(&sqlite_id, None)
            .expect("sqlite key");
        assert_eq!(sqlite_key.database, "main");
        assert_eq!(
            manager
                .resolve_session_key(&sqlite_id, Some("main"))
                .expect("sqlite explicit main")
                .database,
            "main"
        );
        assert!(manager
            .resolve_session_key(&sqlite_id, Some("other"))
            .is_err());

        // No live session exists before connect; the lookup is isolated per pair.
        assert!(!manager.is_connected(&pg_id).expect("not connected"));
        assert!(!manager
            .is_database_connected(&pg_id, Some("analytics"))
            .expect("not connected db"));
        assert_eq!(
            manager
                .list_databases(&sqlite_id)
                .await
                .expect("sqlite databases"),
            vec!["main".to_owned()]
        );
    }

    #[tokio::test]
    async fn workspace_and_workbook_methods_round_trip_through_manager() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
            .expect("load manager");
        let workbook = manager.workbook_create("Reports").expect("create workbook");
        let query = manager
            .workbook_save_query(&workbook.id, "Daily", "SELECT 1")
            .expect("save query");
        let tab = WorkspaceTab {
            id: "tab-1".to_owned(),
            title: "Query 1".to_owned(),
            custom_title: None,
            sql: "SELECT 1".to_owned(),
            connection_id: None,
            database_name: Some("main".to_owned()),
            workbook_id: Some(workbook.id.clone()),
            workbook_query_id: Some(query.id.clone()),
            sort_order: 0,
            is_active: true,
            cursor_offset: None,
            updated_at: 0,
        };
        manager
            .workspace_save_tabs(std::slice::from_ref(&tab), Some(&tab.id))
            .expect("save tabs");
        let loaded = manager.workspace_load_tabs().expect("load tabs");
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].workbook_query_id.as_deref(), Some(query.id.as_str()));
        assert_eq!(
            manager
                .workbook_list_queries(&workbook.id)
                .expect("list queries")
                .len(),
            1
        );
    }

    #[test]
    fn legacy_connection_metadata_defaults_environment_and_read_only() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let legacy = r#"{
  "version": 1,
  "connections": [
    {
      "driver": "postgres",
      "id": "11111111-1111-4111-8111-111111111111",
      "name": "Legacy PostgreSQL",
      "host": "localhost",
      "port": 5432,
      "database": "app",
      "username": "postgres",
      "sslMode": "prefer",
      "sslRootCertPath": null,
      "connectTimeoutMs": 5000
    },
    {
      "driver": "sqlite",
      "id": "22222222-2222-4222-8222-222222222222",
      "name": "Legacy SQLite",
      "path": "/tmp/legacy.sqlite",
      "readOnly": false,
      "createIfMissing": true
    }
  ]
}"#;
        fs::write(&config_path, legacy).expect("write legacy metadata");

        let manager =
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("legacy connections.json must deserialize");
        let configs = manager.list_connections().expect("list connections");
        assert_eq!(configs.len(), 2);

        let postgres = configs
            .iter()
            .find(|config| config.driver() == DbDriver::Postgres)
            .expect("legacy postgres config");
        assert_eq!(postgres.environment(), ConnectionEnvironment::None);
        assert!(!postgres.read_only());
        assert!(postgres.ssh_config().is_none());
        assert!(!postgres.ssh_enabled());

        let sqlite = configs
            .iter()
            .find(|config| config.driver() == DbDriver::Sqlite)
            .expect("legacy sqlite config");
        assert_eq!(sqlite.environment(), ConnectionEnvironment::None);
        assert!(!sqlite.read_only());
    }

    #[test]
    fn metadata_persists_without_passwords() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let store = Arc::new(MemoryCredentialStore::default());
        let manager =
            ConnectionManager::load(config_path.clone(), store.clone()).expect("load manager");

        let config = ConnectionConfig::Postgres {
            id: String::new(),
            name: "Production".to_owned(),
            host: "db.example.test".to_owned(),
            port: 5432,
            database: "app".to_owned(),
            username: "app_user".to_owned(),
            ssl_mode: SslMode::VerifyFull,
            ssl_root_cert_path: None,
            connect_timeout_ms: 5_000,
            environment: ConnectionEnvironment::Production,
            read_only: true,
            ssh: None,
        };
        let saved = manager
            .save_connection(config, Some("super-secret-password".to_owned()), None)
            .expect("save postgres connection");
        let id = saved.id().to_owned();

        assert_eq!(store.stored(&id).as_deref(), Some("super-secret-password"));
        let raw = fs::read_to_string(&config_path).expect("read metadata file");
        assert!(!raw.contains("super-secret-password"));
        assert!(!raw.contains("password"));
        assert!(raw.contains("db.example.test"));
        assert!(raw.contains("\"environment\": \"production\""));
        assert!(raw.contains("\"readOnly\": true"));

        let reloaded = ConnectionManager::load(config_path, store.clone()).expect("reload");
        assert_eq!(reloaded.list_connections().expect("list").len(), 1);

        reloaded.delete_connection(&id).expect("delete");
        assert!(reloaded.list_connections().expect("list").is_empty());
        assert!(store.stored(&id).is_none());
    }

    #[test]
    fn ssh_metadata_and_keychain_secret_are_stored_separately() {
        use crate::models::{SshAuthMethod, SshConfig};

        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let store = Arc::new(MemoryCredentialStore::default());
        let manager =
            ConnectionManager::load(config_path.clone(), store.clone()).expect("load manager");

        let ssh = SshConfig {
            enabled: true,
            host: "bastion.example.test".to_owned(),
            port: 2222,
            username: "deploy".to_owned(),
            auth_method: SshAuthMethod::Key,
            private_key_path: Some("/Users/tester/.ssh/id_ed25519".to_owned()),
        };
        let config = ConnectionConfig::Postgres {
            id: String::new(),
            name: "Tunneled".to_owned(),
            host: "db.internal".to_owned(),
            port: 5432,
            database: "app".to_owned(),
            username: "app_user".to_owned(),
            ssl_mode: SslMode::Prefer,
            ssl_root_cert_path: None,
            connect_timeout_ms: 5_000,
            environment: ConnectionEnvironment::None,
            read_only: false,
            ssh: Some(ssh.clone()),
        };
        let saved = manager
            .save_connection(
                config,
                Some("pg-secret".to_owned()),
                Some("ssh-key-passphrase".to_owned()),
            )
            .expect("save tunneled connection");
        let id = saved.id().to_owned();

        assert_eq!(store.stored(&id).as_deref(), Some("pg-secret"));
        assert_eq!(
            store.stored_ssh(&id).as_deref(),
            Some("ssh-key-passphrase")
        );
        let raw = fs::read_to_string(&config_path).expect("read metadata");
        assert!(!raw.contains("pg-secret"));
        assert!(!raw.contains("ssh-key-passphrase"));
        assert!(!raw.contains("passphrase"));
        assert!(raw.contains("\"ssh\""));
        assert!(raw.contains("\"port\": 2222"));
        assert!(raw.contains("\"authMethod\": \"key\""));

        // Re-saving without a new secret preserves the existing Keychain item.
        let mut updated = saved.clone();
        if let ConnectionConfig::Postgres { name, .. } = &mut updated {
            *name = "Tunneled renamed".to_owned();
        }
        manager
            .save_connection(updated, None, None)
            .expect("save without replacing ssh secret");
        assert_eq!(
            store.stored_ssh(&id).as_deref(),
            Some("ssh-key-passphrase")
        );

        // Switching to agent auth clears the stale SSH secret.
        let mut agent = saved;
        if let ConnectionConfig::Postgres { ssh: Some(ssh), .. } = &mut agent {
            ssh.auth_method = SshAuthMethod::Agent;
            ssh.private_key_path = None;
        }
        manager
            .save_connection(agent, None, None)
            .expect("save agent auth");
        assert!(store.stored_ssh(&id).is_none());

        // Metadata still has the non-secret SSH settings after reload.
        let reloaded = ConnectionManager::load(config_path, store.clone()).expect("reload");
        let listed = reloaded.list_connections().expect("list");
        assert_eq!(listed.len(), 1);
        let loaded_ssh = listed[0].ssh_config().expect("ssh config");
        assert_eq!(loaded_ssh.host, ssh.host);
        assert_eq!(loaded_ssh.port, ssh.port);
        assert_eq!(loaded_ssh.username, ssh.username);

        reloaded.delete_connection(&id).expect("delete");
        assert!(store.stored(&id).is_none());
        assert!(store.stored_ssh(&id).is_none());
    }

    #[tokio::test]
    async fn sqlite_import_reports_progress_rejects_busy_and_read_only() {
        use crate::models::{
            ColumnMapping, ExportFormat, ImportErrorMode, ImportMode, ImportProgress,
            ImportRequest,
        };

        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        let db_path = temp.path().join("import.sqlite");
        {
            let connection = rusqlite::Connection::open(&db_path).expect("open fixture");
            connection
                .execute_batch(
                    "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, skipped TEXT);",
                )
                .expect("create table");
        }
        let saved = manager
            .save_connection(
                sqlite_config("", &db_path.to_string_lossy(), false),
                None,
                None,
            )
            .expect("save connection");
        let id = saved.id().to_owned();
        manager.connect(&id).await.expect("connect");

        let csv_path = temp.path().join("items.csv");
        std::fs::write(&csv_path, "id,name,ignored\n1,Ada,x\n2,Grace,y\n").expect("write csv");
        let make_request = |query_id: String| ImportRequest {
            query_id,
            connection_id: id.clone(),
            database_name: None,
            schema: None,
            table: "items".to_owned(),
            source_path: csv_path.to_string_lossy().into_owned(),
            format: ExportFormat::Csv,
            has_header: true,
            delimiter: None,
            column_mapping: vec![
                ColumnMapping {
                    source_index: 0,
                    source_name: "id".to_owned(),
                    target_column: Some("id".to_owned()),
                },
                ColumnMapping {
                    source_index: 1,
                    source_name: "name".to_owned(),
                    target_column: Some("name".to_owned()),
                },
                ColumnMapping {
                    source_index: 2,
                    source_name: "ignored".to_owned(),
                    target_column: None,
                },
            ],
            mode: ImportMode::Transactional,
            on_error: ImportErrorMode::Rollback,
        };

        let progress = Arc::new(Mutex::new(Vec::<ImportProgress>::new()));
        let captured = Arc::clone(&progress);
        let callback: crate::db::import::ImportProgressCallback =
            Arc::new(move |event| captured.lock().expect("progress").push(event));
        let result = manager
            .import_table(
                make_request(Uuid::new_v4().to_string()),
                Some(callback),
            )
            .await
            .expect("import csv");
        assert_eq!(result.rows_imported, 2);
        assert_eq!(result.rows_skipped, 0);
        assert!(!result.canceled);
        assert!(!result.used_copy);
        let final_rows = {
            let events = progress.lock().expect("progress");
            assert!(!events.is_empty());
            events.last().expect("final progress").rows_processed
        };
        assert_eq!(final_rows, 2);

        let events = manager
            .execute_query_collect(request(&id, "SELECT COUNT(*) FROM items", None))
            .await
            .expect("count rows");
        let count = events.iter().find_map(|event| match event {
            QueryEvent::Batch { batch } => match batch.rows.first()?.first()? {
                CellValue::I64(value) => Some(value.clone()),
                _ => None,
            },
            _ => None,
        });
        assert_eq!(count.as_deref(), Some("2"));

        // A concurrent user query makes the import reject immediately.
        let running = manager
            .start_query_async(request(
                &id,
                "WITH RECURSIVE cnt(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000000) SELECT count(*) FROM cnt",
                None,
            ))
            .await
            .expect("start long query");
        let busy = manager
            .import_table(make_request(Uuid::new_v4().to_string()), None)
            .await
            .expect_err("busy import");
        assert_eq!(busy.code, ErrorCode::ConnectionBusy);
        let _ = manager.cancel_query(&running.query_id).await;
        drop(running.receiver);
        running.driver.await.expect("driver finishes");

        // Read-only connections reject imports before any write.
        manager.disconnect(&id).expect("disconnect");
        manager
            .save_connection(
                sqlite_config(&id, &db_path.to_string_lossy(), true),
                None,
                None,
            )
            .expect("save read-only");
        manager.connect(&id).await.expect("connect read-only");
        let read_only = manager
            .import_table(make_request(Uuid::new_v4().to_string()), None)
            .await
            .expect_err("read-only import");
        assert_eq!(read_only.code, ErrorCode::InvalidRequest);
        assert!(read_only.message.contains("read-only"));
    }

    fn result_snapshot_manager() -> (tempfile::TempDir, Arc<ConnectionManager>) {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        (temp, manager)
    }

    fn snapshot_columns(specs: &[(&str, &str)]) -> Vec<ColumnMeta> {
        specs
            .iter()
            .map(|(name, type_name)| ColumnMeta {
                name: (*name).to_owned(),
                type_name: (*type_name).to_owned(),
                type_oid: None,
                nullable: None,
                primary_key: false,
            })
            .collect()
    }

    #[tokio::test]
    async fn local_result_snapshot_preserves_i64_precision_and_storage_classes() {
        let (_temp, manager) = result_snapshot_manager();
        let columns = snapshot_columns(&[
            ("id", "int8"),
            ("min_val", "int8"),
            ("max_val", "int8"),
            ("ratio", "float8"),
            ("flag", "bool"),
            ("payload", "bytea"),
            ("meta", "jsonb"),
            ("note", "text"),
        ]);
        let rows = vec![
            vec![
                CellValue::from_i64(1),
                CellValue::from_i64(i64::MIN),
                CellValue::from_i64(i64::MAX),
                CellValue::F64(1.25),
                CellValue::Bool(true),
                CellValue::Bytes("3q2+7w==".to_owned()),
                CellValue::Json("{\"id\":9223372036854775807}".to_owned()),
                CellValue::Text("hello".to_owned()),
            ],
            vec![
                CellValue::from_i64(2),
                CellValue::Null,
                CellValue::Null,
                CellValue::F64(-3.5),
                CellValue::Bool(false),
                CellValue::Bytes(String::new()),
                CellValue::Json("null".to_owned()),
                CellValue::Text(String::new()),
            ],
        ];
        manager
            .result_snapshot_create("tab-1", columns, rows)
            .expect("create snapshot");

        let result = manager
            .result_snapshot_query(
                "tab-1",
                "SELECT id, min_val, max_val, ratio, flag, payload, meta, note FROM results ORDER BY id",
                None,
            )
            .await
            .expect("query snapshot");
        assert_eq!(
            result
                .columns
                .iter()
                .map(|column| column.name.as_str())
                .collect::<Vec<_>>(),
            vec![
                "id", "min_val", "max_val", "ratio", "flag", "payload", "meta", "note"
            ]
        );
        assert_eq!(
            result.rows[0],
            vec![
                CellValue::I64("1".to_owned()),
                CellValue::I64(i64::MIN.to_string()),
                CellValue::I64(i64::MAX.to_string()),
                CellValue::F64(1.25),
                CellValue::I64("1".to_owned()),
                CellValue::Bytes("3q2+7w==".to_owned()),
                CellValue::Text("{\"id\":9223372036854775807}".to_owned()),
                CellValue::Text("hello".to_owned()),
            ]
        );
        assert_eq!(
            result.rows[1],
            vec![
                CellValue::I64("2".to_owned()),
                CellValue::Null,
                CellValue::Null,
                CellValue::F64(-3.5),
                CellValue::I64("0".to_owned()),
                CellValue::Bytes(String::new()),
                CellValue::Text("null".to_owned()),
                CellValue::Text(String::new()),
            ]
        );

        let storage_classes = manager
            .result_snapshot_query(
                "tab-1",
                "SELECT typeof(id), typeof(ratio), typeof(flag), typeof(payload), typeof(meta), typeof(note) FROM results LIMIT 1",
                None,
            )
            .await
            .expect("typeof query");
        assert_eq!(
            storage_classes.rows[0],
            vec![
                CellValue::Text("integer".to_owned()),
                CellValue::Text("real".to_owned()),
                CellValue::Text("integer".to_owned()),
                CellValue::Text("blob".to_owned()),
                CellValue::Text("text".to_owned()),
                CellValue::Text("text".to_owned()),
            ]
        );
    }

    #[tokio::test]
    async fn local_result_snapshot_supports_group_by_aggregation_and_windows() {
        let (_temp, manager) = result_snapshot_manager();
        let columns = snapshot_columns(&[("dept", "text"), ("amount", "int8")]);
        let rows = vec![
            vec![CellValue::Text("eng".to_owned()), CellValue::from_i64(10)],
            vec![CellValue::Text("ops".to_owned()), CellValue::from_i64(5)],
            vec![CellValue::Text("eng".to_owned()), CellValue::from_i64(20)],
        ];
        manager
            .result_snapshot_create("tab-agg", columns, rows)
            .expect("create snapshot");

        let grouped = manager
            .result_snapshot_query(
                "tab-agg",
                "SELECT dept, COUNT(*) AS n, SUM(amount) AS total FROM results GROUP BY dept ORDER BY dept",
                None,
            )
            .await
            .expect("group by query");
        assert_eq!(
            grouped.rows,
            vec![
                vec![
                    CellValue::Text("eng".to_owned()),
                    CellValue::I64("2".to_owned()),
                    CellValue::I64("30".to_owned()),
                ],
                vec![
                    CellValue::Text("ops".to_owned()),
                    CellValue::I64("1".to_owned()),
                    CellValue::I64("5".to_owned()),
                ],
            ]
        );

        let windowed = manager
            .result_snapshot_query(
                "tab-agg",
                "WITH ranked AS (SELECT dept, amount, ROW_NUMBER() OVER (PARTITION BY dept ORDER BY amount DESC) AS rn FROM results) SELECT dept, amount, rn FROM ranked WHERE rn = 1 ORDER BY dept",
                None,
            )
            .await
            .expect("window query");
        assert_eq!(
            windowed.rows,
            vec![
                vec![
                    CellValue::Text("eng".to_owned()),
                    CellValue::I64("20".to_owned()),
                    CellValue::I64("1".to_owned()),
                ],
                vec![
                    CellValue::Text("ops".to_owned()),
                    CellValue::I64("5".to_owned()),
                    CellValue::I64("1".to_owned()),
                ],
            ]
        );

        let capped = manager
            .result_snapshot_query("tab-agg", "SELECT amount FROM results ORDER BY amount", Some(2))
            .await
            .expect("capped query");
        assert!(capped.truncated);
        assert_eq!(capped.rows.len(), 2);

        let zero_cap = manager
            .result_snapshot_query("tab-agg", "SELECT amount FROM results", Some(0))
            .await
            .expect_err("zero cap must be rejected");
        assert_eq!(zero_cap.code, ErrorCode::InvalidRequest);
    }

    #[tokio::test]
    async fn local_result_snapshot_handles_nulls_and_rejects_writes() {
        let (_temp, manager) = result_snapshot_manager();
        let columns = snapshot_columns(&[("id", "int8"), ("label", "text"), ("score", "int8")]);
        let rows = vec![
            vec![
                CellValue::from_i64(1),
                CellValue::Text("present".to_owned()),
                CellValue::from_i64(10),
            ],
            vec![CellValue::from_i64(2), CellValue::Null, CellValue::Null],
            vec![
                CellValue::from_i64(3),
                CellValue::Text(String::new()),
                CellValue::Null,
            ],
        ];
        manager
            .result_snapshot_create("tab-null", columns, rows)
            .expect("create snapshot");

        let nulls = manager
            .result_snapshot_query(
                "tab-null",
                "SELECT id FROM results WHERE score IS NULL ORDER BY id",
                None,
            )
            .await
            .expect("null query");
        assert_eq!(
            nulls.rows,
            vec![
                vec![CellValue::I64("2".to_owned())],
                vec![CellValue::I64("3".to_owned())],
            ]
        );
        let counts = manager
            .result_snapshot_query(
                "tab-null",
                "SELECT COUNT(*) AS total, COUNT(score) AS scored, COUNT(label) AS labeled FROM results",
                None,
            )
            .await
            .expect("count query");
        assert_eq!(
            counts.rows[0],
            vec![
                CellValue::I64("3".to_owned()),
                CellValue::I64("1".to_owned()),
                CellValue::I64("2".to_owned()),
            ]
        );

        for sql in [
            "INSERT INTO results VALUES (4, 'x', 1)",
            "UPDATE results SET score = 1",
            "DELETE FROM results",
            "DROP TABLE results",
            "CREATE TABLE other (id INTEGER)",
            "ALTER TABLE results ADD COLUMN extra TEXT",
            "ATTACH DATABASE ':memory:' AS other",
            "PRAGMA writable_schema = ON",
            "SELECT * FROM results; SELECT 1",
            "WITH x AS (SELECT 1) INSERT INTO results (id, label, score) SELECT 4, 'x', 1",
            "",
            "   -- only comment",
        ] {
            let error = manager
                .result_snapshot_query("tab-null", sql, None)
                .await
                .expect_err(sql);
            assert_eq!(error.code, ErrorCode::InvalidRequest, "{sql}");
        }

        // Trailing semicolons/comments remain valid and the snapshot still works.
        for sql in [
            "SELECT id FROM results ORDER BY id;",
            "SELECT id FROM results ORDER BY id; -- trailing comment",
            "WITH x AS (SELECT 1 AS v) SELECT v FROM x",
            "VALUES (1)",
        ] {
            manager
                .result_snapshot_query("tab-null", sql, None)
                .await
                .expect(sql);
        }
    }

    #[tokio::test]
    async fn local_result_snapshot_cleanup_drop_shutdown_and_cap() {
        let (_temp, manager) = result_snapshot_manager();
        let columns = snapshot_columns(&[("id", "int8")]);
        let rows = vec![vec![CellValue::from_i64(7)]];

        manager
            .result_snapshot_create("snap-a", columns.clone(), rows.clone())
            .expect("create a");
        manager
            .result_snapshot_query("snap-a", "SELECT id FROM results", None)
            .await
            .expect("query a");
        manager.result_snapshot_drop("snap-a").expect("drop a");
        let missing = manager
            .result_snapshot_query("snap-a", "SELECT id FROM results", None)
            .await
            .expect_err("dropped snapshot must not be queryable");
        assert_eq!(missing.code, ErrorCode::InvalidRequest);
        assert!(missing.message.contains("not found"));
        manager
            .result_snapshot_drop("snap-a")
            .expect("drop is idempotent");

        manager
            .result_snapshot_create("snap-shutdown", columns.clone(), rows.clone())
            .expect("create shutdown");
        manager.shutdown();
        let cleared = manager
            .result_snapshot_query("snap-shutdown", "SELECT id FROM results", None)
            .await
            .expect_err("shutdown must clear snapshots");
        assert_eq!(cleared.code, ErrorCode::InvalidRequest);

        for index in 0..=MAX_LOCAL_RESULT_SNAPSHOTS {
            manager
                .result_snapshot_create(format!("cap-{index}"), columns.clone(), rows.clone())
                .expect("create capped snapshot");
        }
        assert_eq!(manager.local_results.len(), MAX_LOCAL_RESULT_SNAPSHOTS);
        let evicted = manager
            .result_snapshot_query("cap-0", "SELECT id FROM results", None)
            .await
            .expect_err("oldest snapshot is evicted");
        assert_eq!(evicted.code, ErrorCode::InvalidRequest);
        let newest_id = format!("cap-{MAX_LOCAL_RESULT_SNAPSHOTS}");
        let newest = manager
            .result_snapshot_query(&newest_id, "SELECT id FROM results", None)
            .await
            .expect("newest snapshot remains");
        assert_eq!(newest.rows, vec![vec![CellValue::I64("7".to_owned())]]);
    }
}

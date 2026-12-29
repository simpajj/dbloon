//! Connection manager and live session registry.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::credentials::CredentialStore;
use crate::db::cancel::{ActiveQuery, CancelFlag, CancelHandle};
use crate::db::export::{temporary_export_path, TempExportGuard};
use crate::db::postgres::connect::{open_postgres, probe_postgres};
use crate::db::schema::{NodeKey, NodeRegistry};
use crate::db::sqlite::connect::{open_sqlite, probe_sqlite};
use crate::db::{ActiveConnection, DriverOutcome, PostgresSession, SqliteSession};
use crate::error::AppError;
use crate::history::{HistoryStore, NewHistoryEntry, HISTORY_FILE_NAME};
use crate::models::query::{QueryEvent, QueryId, QueryRequest, QueryStats};
use crate::models::{
    BatchUpdateRequest, BatchUpdateResult, ColumnMeta, ConnectionConfig, ConnectionId,
    ConnectionInfo, ConnectionTestResult, DbDriver, ExportFormat, HistoryStatus,
    QueryExportResult, QueryHistoryEntry, RelationInfo, SchemaNode,
};

const CONNECTIONS_FILE_VERSION: u32 = 1;
const CONNECTIONS_FILE_NAME: &str = "connections.json";

#[derive(Debug, Serialize, Deserialize)]
struct ConnectionFile {
    version: u32,
    connections: Vec<ConnectionConfig>,
}

struct ActiveSession {
    info: ConnectionInfo,
    connection: ActiveConnection,
    busy_query: Mutex<Option<QueryId>>,
    schema_in_flight: AtomicBool,
    node_registry: Mutex<NodeRegistry>,
    healthy: AtomicBool,
}

impl ActiveSession {
    fn new(info: ConnectionInfo, connection: ActiveConnection) -> Self {
        Self {
            info,
            connection,
            busy_query: Mutex::new(None),
            schema_in_flight: AtomicBool::new(false),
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

/// Clears the schema-operation marker on every exit path.
struct SchemaOpGuard {
    session: Arc<ActiveSession>,
}

impl Drop for SchemaOpGuard {
    fn drop(&mut self) {
        self.session.schema_in_flight.store(false, Ordering::SeqCst);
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

fn acquire_busy_slot(
    session: &Arc<ActiveSession>,
    slot_id: &str,
) -> Result<BusySlotGuard, AppError> {
    if !session.healthy.load(Ordering::SeqCst) {
        return Err(AppError::connection_failed(
            "Connection is in an unhealthy state; disconnect and reconnect before updating.",
        ));
    }
    let mut busy = lock(&session.busy_query, "connection query slot")?;
    if busy.is_some() {
        return Err(AppError::connection_busy(
            "Connection already has an in-flight query or update.",
        ));
    }
    if session.schema_in_flight.load(Ordering::SeqCst) {
        return Err(AppError::connection_busy(
            "Connection already has an in-flight schema operation.",
        ));
    }
    *busy = Some(slot_id.to_owned());
    drop(busy);
    Ok(BusySlotGuard {
        session: Arc::clone(session),
        slot_id: slot_id.to_owned(),
    })
}

fn acquire_schema_op(session: &Arc<ActiveSession>) -> Result<SchemaOpGuard, AppError> {
    if !session.healthy.load(Ordering::SeqCst) {
        return Err(AppError::connection_failed(
            "Connection is in an unhealthy state; disconnect and reconnect before inspecting schema.",
        ));
    }

    let busy = lock(&session.busy_query, "connection query slot")?;
    if busy.is_some() {
        return Err(AppError::connection_busy(
            "Connection already has an in-flight query.",
        ));
    }
    if session.schema_in_flight.swap(true, Ordering::SeqCst) {
        return Err(AppError::connection_busy(
            "Connection already has an in-flight schema operation.",
        ));
    }
    drop(busy);
    Ok(SchemaOpGuard {
        session: Arc::clone(session),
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
    metadata: Mutex<BTreeMap<ConnectionId, ConnectionConfig>>,
    active: Mutex<HashMap<ConnectionId, Arc<ActiveSession>>>,
    connecting: Mutex<HashSet<ConnectionId>>,
    active_queries: Arc<Mutex<HashMap<QueryId, ActiveQuery>>>,
}

impl ConnectionManager {
    /// Loads saved metadata from `config_path` (or starts empty if it does not exist).
    pub fn load(
        config_path: PathBuf,
        credentials: Arc<dyn CredentialStore>,
    ) -> Result<Self, AppError> {
        let metadata = load_metadata(&config_path)?;
        let history = HistoryStore::open(&history_path_in(&config_path))?;
        Ok(Self {
            config_path,
            credentials,
            history,
            metadata: Mutex::new(metadata),
            active: Mutex::new(HashMap::new()),
            connecting: Mutex::new(HashSet::new()),
            active_queries: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Default metadata file path inside a platform app config directory.
    pub fn config_path_in(config_dir: &Path) -> PathBuf {
        config_dir.join(CONNECTIONS_FILE_NAME)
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

        if let Some(password) = password {
            self.credentials.set_password(&connection_id, &password)?;
        } else if matches!(config, ConnectionConfig::Sqlite { .. }) {
            // Clean up a credential if this UUID was previously a PostgreSQL connection.
            self.credentials.delete_password(&connection_id)?;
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

    /// Removes saved metadata, deletes the Keychain password, and closes any
    /// active session. Idempotent for unknown IDs.
    pub fn delete_connection(&self, connection_id: &str) -> Result<(), AppError> {
        self.cancel_queries_for_connection(connection_id)?;
        if let Some(session) = {
            let mut active = lock(&self.active, "active connections")?;
            active.remove(connection_id)
        } {
            close_session(session);
        }

        let mut metadata = lock(&self.metadata, "connection metadata")?;
        if let Some(removed) = metadata.remove(connection_id) {
            if let Err(error) = persist_metadata(&self.config_path, &metadata) {
                metadata.insert(connection_id.to_owned(), removed);
                return Err(error);
            }
        }
        drop(metadata);

        self.credentials.delete_password(connection_id)?;
        Ok(())
    }

    /// Tests an unsaved or saved configuration without registering a session.
    ///
    /// `password_override` takes precedence over a password previously saved
    /// under `config.id`.
    pub async fn test_connection(
        &self,
        config: ConnectionConfig,
        password_override: Option<String>,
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
                let version = probe_postgres(&config, password.as_deref()).await?;
                Ok(ConnectionTestResult {
                    server_version: format!("PostgreSQL {version}"),
                    latency_ms: elapsed_ms(started),
                })
            }
        }
    }

    /// Connects using saved metadata and the Keychain password, registering the
    /// live session. Calling `connect` for an already-connected ID returns its
    /// existing `ConnectionInfo`.
    pub async fn connect(&self, connection_id: &str) -> Result<ConnectionInfo, AppError> {
        let config = {
            let metadata = lock(&self.metadata, "connection metadata")?;
            metadata
                .get(connection_id)
                .cloned()
                .ok_or_else(|| AppError::connection_not_found(connection_id))?
        };

        {
            let active = lock(&self.active, "active connections")?;
            if let Some(session) = active.get(connection_id) {
                return Ok(session.info.clone());
            }
        }

        {
            let mut connecting = lock(&self.connecting, "connecting connections")?;
            if !connecting.insert(connection_id.to_owned()) {
                return Err(AppError::connection_busy(format!(
                    "Connection '{connection_id}' is already being opened."
                )));
            }
        }

        let guard = ConnectingGuard {
            manager: self,
            connection_id: connection_id.to_owned(),
        };

        let session = self.open_session(&config).await?;
        let info = session.info.clone();

        let mut active = lock(&self.active, "active connections")?;
        if let Some(existing) = active.get(connection_id) {
            let existing_info = existing.info.clone();
            drop(active);
            session.connection.close();
            drop(guard);
            return Ok(existing_info);
        }
        active.insert(connection_id.to_owned(), Arc::new(session));
        drop(active);
        drop(guard);

        Ok(info)
    }

    /// Disconnects an active session. Idempotent for unknown/already-closed IDs.
    pub fn disconnect(&self, connection_id: &str) -> Result<(), AppError> {
        self.cancel_queries_for_connection(connection_id)?;
        let session = {
            let mut active = lock(&self.active, "active connections")?;
            active.remove(connection_id)
        };
        if let Some(session) = session {
            close_session(session);
        }
        Ok(())
    }

    /// Returns whether a live session is currently registered for `connection_id`.
    pub fn is_connected(&self, connection_id: &str) -> Result<bool, AppError> {
        let active = lock(&self.active, "active connections")?;
        Ok(active.contains_key(connection_id))
    }

    /// Returns whether a query ID is currently registered as active.
    pub fn is_query_active(&self, query_id: &str) -> Result<bool, AppError> {
        let registry = lock(&self.active_queries, "active queries")?;
        Ok(registry.contains_key(query_id))
    }

    fn active_session(&self, connection_id: &str) -> Result<Arc<ActiveSession>, AppError> {
        let active = lock(&self.active, "active connections")?;
        active
            .get(connection_id)
            .cloned()
            .ok_or_else(|| AppError::connection_not_found(connection_id))
    }

    /// Returns the root schema nodes for a live connection.
    pub async fn schema_get_roots(&self, connection_id: &str) -> Result<Vec<SchemaNode>, AppError> {
        let session = self.active_session(connection_id)?;
        let _guard = acquire_schema_op(&session)?;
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
        let session = self.active_session(connection_id)?;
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

        let _guard = acquire_schema_op(&session)?;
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
        let session = self.active_session(connection_id)?;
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

        let _guard = acquire_schema_op(&session)?;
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

    /// Resolves a table/view by name and returns its catalog column metadata.
    pub async fn schema_get_relation_info(
        &self,
        connection_id: &str,
        schema: Option<String>,
        name: String,
    ) -> Result<RelationInfo, AppError> {
        if name.trim().is_empty() {
            return Err(AppError::invalid_request(
                "Relation name must not be empty.",
            ));
        }
        let session = self.active_session(connection_id)?;
        let _guard = acquire_schema_op(&session)?;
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

    /// Executes a validated batch of parameterized `UPDATE` statements inside
    /// one transaction. Each statement must affect exactly one row; otherwise
    /// the entire transaction is rolled back.
    pub async fn execute_batch_update(
        &self,
        request: BatchUpdateRequest,
    ) -> Result<BatchUpdateResult, AppError> {
        crate::db::update::validate_request(&request)?;
        let session = self.active_session(&request.connection_id)?;
        if session.info.read_only {
            return Err(AppError::invalid_request(
                "Connection is read-only; updates are not allowed.",
            ));
        }
        let slot_id = format!("__batch_update__{}", Uuid::new_v4());
        let _guard = acquire_busy_slot(&session, &slot_id)?;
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

    /// Validates and starts a query, claiming the connection's single in-flight
    /// slot and registering its cancellation handle before spawning the driver.
    pub fn start_query(self: &Arc<Self>, request: QueryRequest) -> Result<RunningQuery, AppError> {
        let row_cap = request.effective_row_cap()?;
        if request.query_id.trim().is_empty() {
            return Err(AppError::invalid_request("queryId must not be empty."));
        }
        let (session, cancel_requested, guard) =
            self.begin_query_slot(&request.connection_id, &request.query_id)?;

        let query_id = request.query_id.clone();
        let connection_id = request.connection_id.clone();
        let sql = request.sql.clone();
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
                manager.invalidate_session(&connection_id, &driver_session);
            }
        });

        Ok(RunningQuery {
            query_id,
            receiver,
            driver,
        })
    }

    /// Claims the connection's single execution slot and active-query registry
    /// entry, returning an RAII guard that releases both on drop.
    fn begin_query_slot(
        &self,
        connection_id: &str,
        query_id: &str,
    ) -> Result<(Arc<ActiveSession>, CancelFlag, ActiveQueryGuard), AppError> {
        let session = self.active_session(connection_id)?;
        if !session.healthy.load(Ordering::SeqCst) {
            return Err(AppError::new(
                crate::error::ErrorCode::ConnectionFailed,
                format!(
                    "Connection '{connection_id}' is in an unhealthy state; disconnect and reconnect before querying."
                ),
            ));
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
                return Err(AppError::connection_busy(format!(
                    "Connection '{connection_id}' already has an in-flight query."
                )));
            }
            if session.schema_in_flight.load(Ordering::SeqCst) {
                return Err(AppError::connection_busy(format!(
                    "Connection '{connection_id}' already has an in-flight schema operation."
                )));
            }
            *busy = Some(query_id.to_owned());
            registry.insert(
                query_id.to_owned(),
                ActiveQuery {
                    connection_id: connection_id.to_owned(),
                    cancel_requested: Arc::clone(&cancel_requested),
                    cancel_handle,
                },
            );
        }

        let guard = ActiveQueryGuard {
            registry: Arc::clone(&self.active_queries),
            session: Arc::clone(&session),
            query_id: query_id.to_owned(),
        };
        Ok((session, cancel_requested, guard))
    }

    /// Streams a query result directly to disk in CSV / JSON / JSONL format.
    /// The export is registered as an active query so `query_cancel(query_id)`
    /// cancels it; partial files are never left behind on failure or cancel.
    pub async fn export_query(
        &self,
        connection_id: ConnectionId,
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
        let (session, cancel_requested, guard) =
            self.begin_query_slot(&connection_id, &query_id)?;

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
                        self.invalidate_session(&connection_id, &session);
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
                    self.invalidate_session(&connection_id, &session);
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

        let sessions: Vec<Arc<ActiveSession>> = {
            let mut active = self
                .active
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            active.drain().map(|(_, session)| session).collect()
        };
        for session in sessions {
            session.healthy.store(false, Ordering::SeqCst);
            close_session(session);
        }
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
        } = self.start_query(request)?;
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

    fn invalidate_session(&self, connection_id: &str, session: &Arc<ActiveSession>) {
        let removed = {
            let Ok(mut active) = self.active.lock() else {
                return;
            };
            match active.get(connection_id) {
                Some(existing) if Arc::ptr_eq(existing, session) => active.remove(connection_id),
                _ => None,
            }
        };
        if let Some(removed) = removed {
            removed.connection.shutdown();
        }
    }

    async fn open_session(&self, config: &ConnectionConfig) -> Result<ActiveSession, AppError> {
        match config {
            ConnectionConfig::Sqlite {
                id,
                name,
                path,
                read_only,
                create_if_missing,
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
                id, name, database, ..
            } => {
                let password = self.credentials.get_password(id)?;
                let opened = open_postgres(config, password.as_deref()).await?;
                let info = ConnectionInfo {
                    connection_id: id.clone(),
                    name: name.clone(),
                    driver: DbDriver::Postgres,
                    database: database.clone(),
                    server_version: format!("PostgreSQL {}", opened.server_version),
                    read_only: false,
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

fn close_session(session: Arc<ActiveSession>) {
    match Arc::try_unwrap(session) {
        Ok(session) => session.connection.close(),
        Err(session) => session.connection.shutdown(),
    }
}

struct ConnectingGuard<'a> {
    manager: &'a ConnectionManager,
    connection_id: ConnectionId,
}

impl Drop for ConnectingGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut connecting) = self.manager.connecting.lock() {
            connecting.remove(&self.connection_id);
        }
    }
}

fn history_path_in(config_path: &Path) -> PathBuf {
    match config_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(HISTORY_FILE_NAME),
        _ => PathBuf::from(HISTORY_FILE_NAME),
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
    use crate::models::{SchemaNodeKind, SslMode};

    fn sqlite_config(id: &str, path: &str, read_only: bool) -> ConnectionConfig {
        ConnectionConfig::Sqlite {
            id: id.to_owned(),
            name: "Local test database".to_owned(),
            path: path.to_owned(),
            read_only,
            create_if_missing: !read_only,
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
            .save_connection(sqlite_config("", &db_path, false), None)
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
            .save_connection(sqlite_config(&id, &db_path, true), None)
            .expect("save read-only");
        let read_only_info = manager.connect(&id).await.expect("connect read-only");
        assert!(read_only_info.read_only);
        {
            let active = manager.active.lock().expect("active lock");
            let session = active.get(&id).expect("active read-only session");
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

    async fn sqlite_query_manager() -> (tempfile::TempDir, Arc<ConnectionManager>, String) {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        let db_path = temp.path().join("query.sqlite");
        let saved = manager
            .save_connection(sqlite_config("", &db_path.to_string_lossy(), false), None)
            .expect("save sqlite connection");
        let id = saved.id().to_owned();
        manager.connect(&id).await.expect("connect sqlite");
        (temp, manager, id)
    }

    fn request(connection_id: &str, sql: &str, row_cap: Option<u32>) -> QueryRequest {
        QueryRequest {
            query_id: Uuid::new_v4().to_string(),
            connection_id: connection_id.to_owned(),
            sql: sql.to_owned(),
            row_cap,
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
            .save_connection(sqlite_config("", &db_path.to_string_lossy(), false), None)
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
        };
        let result = manager
            .execute_batch_update(update)
            .await
            .expect("batch update");
        assert_eq!(result.rows_updated, "2");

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
        };
        let saved = manager
            .save_connection(config, Some("super-secret-password".to_owned()))
            .expect("save postgres connection");
        let id = saved.id().to_owned();

        assert_eq!(store.stored(&id).as_deref(), Some("super-secret-password"));
        let raw = fs::read_to_string(&config_path).expect("read metadata file");
        assert!(!raw.contains("super-secret-password"));
        assert!(!raw.contains("password"));
        assert!(raw.contains("db.example.test"));

        let reloaded = ConnectionManager::load(config_path, store.clone()).expect("reload");
        assert_eq!(reloaded.list_connections().expect("list").len(), 1);

        reloaded.delete_connection(&id).expect("delete");
        assert!(reloaded.list_connections().expect("list").is_empty());
        assert!(store.stored(&id).is_none());
    }
}

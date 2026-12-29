//! Connection manager and live session registry.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::credentials::CredentialStore;
use crate::db::postgres::connect::{open_postgres, probe_postgres};
use crate::db::sqlite::connect::{open_sqlite, probe_sqlite};
use crate::db::{ActiveConnection, PostgresSession, SqliteSession};
use crate::error::AppError;
use crate::models::{
    ConnectionConfig, ConnectionId, ConnectionInfo, ConnectionTestResult, DbDriver,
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
}

/// Owns persisted non-secret connection metadata and live database sessions.
///
/// Managed by Tauri as `Arc<ConnectionManager>`. Internal mutexes are only held
/// for short in-memory operations or file persistence — never across `.await`.
pub struct ConnectionManager {
    config_path: PathBuf,
    credentials: Arc<dyn CredentialStore>,
    metadata: Mutex<BTreeMap<ConnectionId, ConnectionConfig>>,
    active: Mutex<HashMap<ConnectionId, ActiveSession>>,
    connecting: Mutex<HashSet<ConnectionId>>,
}

impl ConnectionManager {
    /// Loads saved metadata from `config_path` (or starts empty if it does not exist).
    pub fn load(
        config_path: PathBuf,
        credentials: Arc<dyn CredentialStore>,
    ) -> Result<Self, AppError> {
        let metadata = load_metadata(&config_path)?;
        Ok(Self {
            config_path,
            credentials,
            metadata: Mutex::new(metadata),
            active: Mutex::new(HashMap::new()),
            connecting: Mutex::new(HashSet::new()),
        })
    }

    /// Default metadata file path inside a platform app config directory.
    pub fn config_path_in(config_dir: &Path) -> PathBuf {
        config_dir.join(CONNECTIONS_FILE_NAME)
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
        if let Some(session) = {
            let mut active = lock(&self.active, "active connections")?;
            active.remove(connection_id)
        } {
            session.connection.close();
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
        active.insert(connection_id.to_owned(), session);
        drop(active);
        drop(guard);

        Ok(info)
    }

    /// Disconnects an active session. Idempotent for unknown/already-closed IDs.
    pub fn disconnect(&self, connection_id: &str) -> Result<(), AppError> {
        let session = {
            let mut active = lock(&self.active, "active connections")?;
            active.remove(connection_id)
        };
        if let Some(session) = session {
            session.connection.close();
        }
        Ok(())
    }

    /// Returns whether a live session is currently registered for `connection_id`.
    pub fn is_connected(&self, connection_id: &str) -> Result<bool, AppError> {
        let active = lock(&self.active, "active connections")?;
        Ok(active.contains_key(connection_id))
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
                let session = ActiveConnection::Sqlite(SqliteSession {
                    connection: Arc::new(Mutex::new(opened.connection)),
                    path: path.clone(),
                    read_only: *read_only,
                });
                Ok(ActiveSession {
                    info,
                    connection: session,
                })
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
                    client: opened.client,
                    cancel_token: opened.cancel_token,
                    connection_task: opened.connection_task,
                }));
                Ok(ActiveSession {
                    info,
                    connection: session,
                })
            }
        }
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
    use crate::models::SslMode;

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

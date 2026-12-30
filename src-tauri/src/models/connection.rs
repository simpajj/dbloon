use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub type ConnectionId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum DbDriver {
    Postgres,
    Sqlite,
}

/// Environment tag for a saved connection. `None` is the backward-compatible
/// default for connections saved before environment tags existed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionEnvironment {
    #[default]
    None,
    Local,
    Staging,
    Production,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub enum SslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

/// Non-secret connection metadata, persisted in the app config directory.
///
/// Passwords are intentionally absent from this type and are stored in the
/// macOS Keychain keyed by `id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(
    tag = "driver",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ConnectionConfig {
    Postgres {
        id: ConnectionId,
        name: String,
        host: String,
        port: u16,
        database: String,
        username: String,
        ssl_mode: SslMode,
        ssl_root_cert_path: Option<String>,
        connect_timeout_ms: u64,
        /// Optional environment tag; legacy files without this field load as `None`.
        #[serde(default)]
        environment: ConnectionEnvironment,
        /// Client guardrail: disables inline edits and asks before mutating SQL.
        /// The opened PostgreSQL session also sets `default_transaction_read_only`.
        #[serde(default)]
        read_only: bool,
    },
    Sqlite {
        id: ConnectionId,
        name: String,
        path: String,
        read_only: bool,
        create_if_missing: bool,
        /// Optional environment tag; legacy files without this field load as `None`.
        #[serde(default)]
        environment: ConnectionEnvironment,
    },
}

impl ConnectionConfig {
    pub fn id(&self) -> &str {
        match self {
            Self::Postgres { id, .. } | Self::Sqlite { id, .. } => id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Postgres { name, .. } | Self::Sqlite { name, .. } => name,
        }
    }

    pub fn driver(&self) -> DbDriver {
        match self {
            Self::Postgres { .. } => DbDriver::Postgres,
            Self::Sqlite { .. } => DbDriver::Sqlite,
        }
    }

    pub fn environment(&self) -> ConnectionEnvironment {
        match self {
            Self::Postgres { environment, .. } | Self::Sqlite { environment, .. } => *environment,
        }
    }

    /// Read-only guardrail flag. For SQLite this is also the driver-level
    /// `SQLITE_OPEN_READ_ONLY` flag.
    pub fn read_only(&self) -> bool {
        match self {
            Self::Postgres { read_only, .. } => *read_only,
            Self::Sqlite { read_only, .. } => *read_only,
        }
    }

    pub fn set_id(&mut self, new_id: String) {
        match self {
            Self::Postgres { id, .. } | Self::Sqlite { id, .. } => *id = new_id,
        }
    }

    /// Validates user-supplied metadata without touching credentials or I/O.
    pub fn validate(&self) -> Result<(), String> {
        if self.name().trim().is_empty() {
            return Err("Connection name must not be empty.".to_owned());
        }

        match self {
            Self::Postgres {
                host,
                port,
                database,
                username,
                connect_timeout_ms,
                ..
            } => {
                if host.trim().is_empty() {
                    return Err("PostgreSQL host must not be empty.".to_owned());
                }
                if *port == 0 {
                    return Err("PostgreSQL port must be between 1 and 65535.".to_owned());
                }
                if database.trim().is_empty() {
                    return Err("PostgreSQL database name must not be empty.".to_owned());
                }
                if username.trim().is_empty() {
                    return Err("PostgreSQL username must not be empty.".to_owned());
                }
                if *connect_timeout_ms == 0 {
                    return Err("Connect timeout must be greater than 0 ms.".to_owned());
                }
            }
            Self::Sqlite {
                path,
                read_only,
                create_if_missing,
                ..
            } => {
                if path.trim().is_empty() {
                    return Err("SQLite database file path must not be empty.".to_owned());
                }
                if *read_only && *create_if_missing {
                    return Err(
                        "A read-only SQLite connection cannot create a missing database file."
                            .to_owned(),
                    );
                }
            }
        }

        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub connection_id: ConnectionId,
    pub name: String,
    pub driver: DbDriver,
    /// PostgreSQL database name, or `"main"` for SQLite.
    pub database: String,
    pub server_version: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub server_version: String,
    pub latency_ms: u64,
}

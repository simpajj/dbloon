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

fn default_ssh_port() -> u16 {
    22
}

/// SSH authentication method for a PostgreSQL tunnel.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum SshAuthMethod {
    Key,
    Password,
    #[default]
    Agent,
}

/// Non-secret SSH bastion metadata for a PostgreSQL connection.
///
/// SSH passwords and private-key passphrases are deliberately absent from this
/// type; they are stored in the macOS Keychain under `ssh:<connection_id>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub auth_method: SshAuthMethod,
    #[serde(default)]
    pub private_key_path: Option<String>,
}

impl SshConfig {
    /// Validates SSH connection metadata without touching credentials or I/O.
    pub fn validate(&self) -> Result<(), String> {
        if self.port == 0 {
            return Err("SSH port must be between 1 and 65535.".to_owned());
        }
        if !self.enabled {
            return Ok(());
        }

        let host = self.host.trim();
        if host.is_empty() {
            return Err("SSH host must not be empty.".to_owned());
        }
        validate_ssh_host(host, "SSH host")?;

        let username = self.username.trim();
        if username.is_empty() {
            return Err("SSH username must not be empty.".to_owned());
        }
        if username.chars().any(|ch| {
            ch.is_whitespace() || ch.is_control() || matches!(ch, '@' | '/' | '\\')
        }) {
            return Err("SSH username contains invalid characters.".to_owned());
        }
        if username.starts_with('-') {
            return Err("SSH username must not start with '-'.".to_owned());
        }

        if matches!(self.auth_method, SshAuthMethod::Key) {
            let key_path = self
                .private_key_path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .ok_or_else(|| {
                    "A private key file path is required when SSH key authentication is selected."
                        .to_owned()
                })?;
            if key_path
                .chars()
                .any(|ch| ch == '\0' || ch == '\n' || ch == '\r' || ch.is_control())
            {
                return Err("SSH private key path contains invalid characters.".to_owned());
            }
        }

        Ok(())
    }
}

/// Validates a host value that will be passed to the native `ssh` process.
pub fn validate_ssh_host(host: &str, label: &str) -> Result<(), String> {
    if host.starts_with('-') {
        return Err(format!("{label} must not start with '-'."));
    }
    if host.chars().any(|ch| {
        ch.is_whitespace() || ch.is_control() || matches!(ch, '@' | '/' | '\\')
    }) {
        return Err(format!("{label} contains invalid characters."));
    }
    Ok(())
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
        /// Optional SSH bastion tunnel; legacy files without this field load as `None`.
        #[serde(default)]
        ssh: Option<SshConfig>,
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

    /// Returns the SSH configuration for PostgreSQL connections when present.
    pub fn ssh_config(&self) -> Option<&SshConfig> {
        match self {
            Self::Postgres { ssh, .. } => ssh.as_ref(),
            Self::Sqlite { .. } => None,
        }
    }

    /// Returns whether this connection should tunnel through an SSH bastion.
    pub fn ssh_enabled(&self) -> bool {
        self.ssh_config().is_some_and(|ssh| ssh.enabled)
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
                ssh,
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
                if let Some(ssh) = ssh {
                    ssh.validate()?;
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

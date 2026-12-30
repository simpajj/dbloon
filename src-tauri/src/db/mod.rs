//! Database driver layer.

pub mod cancel;
pub mod export;
pub mod import;
pub mod postgres;
pub mod schema;
pub mod sqlite;
pub mod update;

use std::sync::{Arc, Mutex};

use rusqlite::{Connection, InterruptHandle};
use tokio::task::AbortHandle;
use tokio_postgres::{CancelToken, Client};

use crate::db::postgres::tls::PgTlsFactory;
use crate::error::AppError;
use crate::models::CellValue;

/// A live, connected database session.
pub enum ActiveConnection {
    Postgres(Box<PostgresSession>),
    Sqlite(SqliteSession),
}

pub struct PostgresSession {
    pub client: Arc<Client>,
    pub cancel_token: CancelToken,
    pub tls: PgTlsFactory,
    pub connection_task: AbortHandle,
}

impl Drop for PostgresSession {
    fn drop(&mut self) {
        self.connection_task.abort();
    }
}

pub struct SqliteSession {
    /// Shared behind a mutex; blocking query operations lock it inside
    /// `spawn_blocking`.
    pub connection: Arc<Mutex<Connection>>,
    pub interrupt_handle: Arc<InterruptHandle>,
    #[allow(dead_code)]
    pub path: String,
    #[allow(dead_code)]
    pub read_only: bool,
}

/// Result of a driver execution after emitting `Started` and `Batch` events.
/// The manager layer emits the single terminal `Finished` / `Failed` event.
pub enum DriverOutcome {
    Finished {
        canceled: bool,
        truncated: bool,
        rows_returned: u64,
        rows_affected: Option<String>,
        connection_healthy: bool,
    },
    Failed(AppError),
    ChannelClosed,
}

/// Placeholder type used by the row batching helpers.
pub type RowValues = Vec<CellValue>;

impl ActiveConnection {
    /// Closes the session. PostgreSQL connection task is aborted and the client
    /// is dropped; SQLite closes when the last connection handle is dropped.
    pub fn close(self) {
        match self {
            Self::Postgres(session) => {
                session.connection_task.abort();
                drop(session);
            }
            Self::Sqlite(session) => {
                drop(session);
            }
        }
    }

    /// Immediately stops network activity without requiring exclusive ownership
    /// (used when a running query still holds a session reference).
    pub fn shutdown(&self) {
        if let Self::Postgres(session) = self {
            session.connection_task.abort();
        }
    }
}

//! Database driver layer.

pub mod postgres;
pub mod sqlite;

use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use tokio::task::AbortHandle;
use tokio_postgres::{CancelToken, Client};

/// A live, connected database session.
pub enum ActiveConnection {
    Postgres(Box<PostgresSession>),
    Sqlite(SqliteSession),
}

pub struct PostgresSession {
    /// Used by future query and cancellation phases. Kept alive with the session.
    #[allow(dead_code)]
    pub client: Client,
    #[allow(dead_code)]
    pub cancel_token: CancelToken,
    pub connection_task: AbortHandle,
}

pub struct SqliteSession {
    /// Shared behind a mutex so future query phases can run blocking work on it.
    #[allow(dead_code)]
    pub connection: Arc<Mutex<Connection>>,
    #[allow(dead_code)]
    pub path: String,
    #[allow(dead_code)]
    pub read_only: bool,
}

impl ActiveConnection {
    /// Closes the session. PostgreSQL connection task is aborted and the client
    /// is dropped; SQLite closes when the last connection handle is dropped.
    pub fn close(self) {
        match self {
            Self::Postgres(session) => {
                session.connection_task.abort();
                drop(session.client);
            }
            Self::Sqlite(session) => {
                drop(session);
            }
        }
    }
}

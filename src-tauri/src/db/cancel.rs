//! Query cancellation registry entries and driver cancellation handles.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::InterruptHandle;
use tokio_postgres::CancelToken;

use crate::db::postgres::tls::PgTlsFactory;
use crate::models::query::QueryId;
use crate::models::ConnectionId;

/// Handle used by `query_cancel` to signal and interrupt an in-flight query.
#[derive(Clone)]
pub enum CancelHandle {
    Postgres {
        cancel_token: CancelToken,
        tls: PgTlsFactory,
    },
    Sqlite {
        interrupt_handle: Arc<InterruptHandle>,
    },
}

impl CancelHandle {
    /// Requests cancellation synchronously where possible. PostgreSQL cancels
    /// are delivered on a spawned task; SQLite interrupts directly and relies
    /// on the progress handler checking the shared flag.
    pub fn request_cancel_sync(&self, cancel_requested: &Arc<AtomicBool>) {
        cancel_requested.store(true, Ordering::SeqCst);
        match self {
            Self::Sqlite { interrupt_handle } => interrupt_handle.interrupt(),
            Self::Postgres { cancel_token, tls } => {
                let cancel_token = cancel_token.clone();
                let tls = tls.clone();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(5),
                            tls.cancel_query(&cancel_token),
                        )
                        .await;
                    });
                }
            }
        }
    }

    /// Requests cancellation and awaits the PostgreSQL cancel request when
    /// applicable. SQLite interruption is synchronous.
    pub async fn request_cancel_async(&self, cancel_requested: &Arc<AtomicBool>) {
        cancel_requested.store(true, Ordering::SeqCst);
        match self {
            Self::Sqlite { interrupt_handle } => interrupt_handle.interrupt(),
            Self::Postgres { cancel_token, tls } => {
                let _ =
                    tokio::time::timeout(Duration::from_secs(5), tls.cancel_query(cancel_token))
                        .await;
            }
        }
    }
}

/// A query currently registered in `ConnectionManager::active_queries`.
pub struct ActiveQuery {
    pub connection_id: ConnectionId,
    pub cancel_requested: Arc<AtomicBool>,
    pub cancel_handle: CancelHandle,
}

impl ActiveQuery {
    pub fn request_cancel_sync(&self) {
        self.cancel_handle
            .request_cancel_sync(&self.cancel_requested);
    }

    pub async fn request_cancel_async(&self) {
        self.cancel_handle
            .request_cancel_async(&self.cancel_requested)
            .await;
    }
}

/// Convenience alias used by the query drivers.
pub type CancelFlag = Arc<AtomicBool>;
pub type QueryIdRef = QueryId;

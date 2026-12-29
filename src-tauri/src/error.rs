use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Stable, machine-readable error categories for IPC.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    InvalidRequest,
    ConnectionExists,
    ConnectionBusy,
    ConnectionNotFound,
    ConnectionFailed,
    SchemaFailed,
    QueryFailed,
    Unsupported,
    CredentialFailed,
    StorageFailed,
    Internal,
}

/// Structured error returned by Tauri commands and query events.
///
/// Messages are user-readable and must never include secrets (passwords, keys).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, thiserror::Error)]
#[ts(export)]
#[error("{message}")]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
    /// PostgreSQL SQLSTATE, when available.
    pub sql_state: Option<String>,
    /// SQLite result code, when available.
    pub native_code: Option<i64>,
    /// Additional detail from the database (PostgreSQL DETAIL).
    pub detail: Option<String>,
    /// Suggested remediation (PostgreSQL HINT).
    pub hint: Option<String>,
    /// 1-based character position in SQL, when available.
    pub position: Option<u32>,
}

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            sql_state: None,
            native_code: None,
            detail: None,
            hint: None,
            position: None,
        }
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }

    pub fn connection_not_found(connection_id: &str) -> Self {
        Self::new(
            ErrorCode::ConnectionNotFound,
            format!("Connection '{connection_id}' was not found."),
        )
    }

    pub fn connection_busy(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::ConnectionBusy, message)
    }

    pub fn connection_failed(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::ConnectionFailed, message)
    }

    pub fn credential_failed(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::CredentialFailed, message)
    }

    pub fn storage_failed(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::StorageFailed, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }
}

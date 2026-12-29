use std::fs;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::error::{AppError, ErrorCode};

/// Result of opening a SQLite file.
pub struct OpenedSqlite {
    pub connection: Connection,
    pub version: String,
}

/// Opens an existing SQLite database (creating it only when connecting, writable,
/// and `create_if_missing` is true).
pub fn open_sqlite(
    path: &str,
    read_only: bool,
    create_if_missing: bool,
) -> Result<OpenedSqlite, AppError> {
    open_sqlite_inner(path, read_only, create_if_missing, true)
}

/// Validates that a SQLite file can be opened without creating it or changing it.
pub fn probe_sqlite(path: &str, read_only: bool) -> Result<OpenedSqlite, AppError> {
    open_sqlite_inner(path, read_only, false, false)
}

fn open_sqlite_inner(
    path: &str,
    read_only: bool,
    create_if_missing: bool,
    allow_create: bool,
) -> Result<OpenedSqlite, AppError> {
    if path.trim().is_empty() {
        return Err(AppError::invalid_request(
            "SQLite database file path must not be empty.",
        ));
    }

    let file_path = Path::new(path);
    match fs::metadata(file_path) {
        Ok(metadata) => {
            if !metadata.is_file() {
                return Err(AppError::connection_failed(format!(
                    "SQLite path '{path}' is not a file."
                )));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if read_only || !create_if_missing || !allow_create {
                let reason = if read_only {
                    "a read-only connection requires an existing database file"
                } else if create_if_missing && !allow_create {
                    "test connection does not create missing database files"
                } else {
                    "enable createIfMissing to create a new database file"
                };
                return Err(AppError::connection_failed(format!(
                    "SQLite database file '{path}' does not exist ({reason})."
                )));
            }
        }
        Err(error) => {
            return Err(AppError::connection_failed(format!(
                "Could not access SQLite database file '{path}': {error}"
            )));
        }
    }

    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
        if create_if_missing && allow_create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        flags
    };

    let connection = Connection::open_with_flags(file_path, flags).map_err(|error| {
        map_sqlite_error(&error, format!("Could not open SQLite database '{path}'"))
    })?;

    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(|error| {
            map_sqlite_error(
                &error,
                format!("Could not configure SQLite database '{path}'"),
            )
        })?;

    let version: String = connection
        .query_row("SELECT sqlite_version()", [], |row| row.get(0))
        .map_err(|error| {
            map_sqlite_error(
                &error,
                format!("Could not read SQLite version from '{path}'"),
            )
        })?;

    Ok(OpenedSqlite {
        connection,
        version,
    })
}

fn map_sqlite_error(error: &rusqlite::Error, context: String) -> AppError {
    let (native_code, message) = match error {
        rusqlite::Error::SqliteFailure(ffi_error, description) => {
            let detail = description
                .as_deref()
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| error.to_string());
            (Some(i64::from(ffi_error.extended_code.get())), detail)
        }
        other => (None, other.to_string()),
    };

    let mut app_error = AppError::new(ErrorCode::ConnectionFailed, format!("{context}: {message}"));
    app_error.native_code = native_code;
    app_error
}

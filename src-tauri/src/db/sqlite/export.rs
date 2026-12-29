//! SQLite streaming export to a temporary file.
//!
//! Rows are stepped one at a time from the existing connection and written
//! through a buffered file writer; no full result set is buffered in memory.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::{Connection, InterruptHandle};

use crate::db::cancel::CancelFlag;
use crate::db::export::{
    export_io_error, ExportFormatter, ExportOutcome,
};
use crate::db::sqlite::query::{
    is_interrupt_error, map_sqlite_error,
};
use crate::db::sqlite::value::decode_row;
use crate::error::AppError;
use crate::models::ExportFormat;
use crate::util::sql::split_statements;

const PROGRESS_HANDLER_OPS: i32 = 1_000;
const EXPORT_BUFFER_CAPACITY: usize = 64 * 1024;

#[allow(clippy::too_many_arguments)]
pub async fn export_query(
    connection: Arc<Mutex<Connection>>,
    interrupt_handle: Arc<InterruptHandle>,
    sql: String,
    format: ExportFormat,
    temp_path: std::path::PathBuf,
    cancel_requested: CancelFlag,
) -> Result<ExportOutcome, AppError> {
    tokio::task::spawn_blocking(move || {
        run_blocking(
            connection,
            interrupt_handle,
            sql,
            format,
            temp_path,
            cancel_requested,
        )
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("SQLite export task failed to complete: {error}"))
    })?
}

fn run_blocking(
    connection: Arc<Mutex<Connection>>,
    interrupt_handle: Arc<InterruptHandle>,
    sql: String,
    format: ExportFormat,
    temp_path: std::path::PathBuf,
    cancel_requested: CancelFlag,
) -> Result<ExportOutcome, AppError> {
    let mut connection = match connection.lock() {
        Ok(connection) => connection,
        Err(_) => {
            return Err(AppError::internal(
                "SQLite connection lock was poisoned.",
            ));
        }
    };

    let handler_flag = Arc::clone(&cancel_requested);
    if let Err(error) = connection.progress_handler(
        PROGRESS_HANDLER_OPS,
        Some(move || handler_flag.load(Ordering::SeqCst)),
    ) {
        return Err(map_sqlite_error(&error));
    }

    let result = export_inner(
        &mut connection,
        &interrupt_handle,
        &sql,
        format,
        &temp_path,
        &cancel_requested,
    );

    let _ = connection.progress_handler(0, None::<fn() -> bool>);

    match &result {
        Ok(outcome) if !outcome.canceled => {}
        _ => {
            let _ = std::fs::remove_file(&temp_path);
        }
    }
    result
}

fn export_inner(
    connection: &mut Connection,
    interrupt_handle: &Arc<InterruptHandle>,
    sql: &str,
    format: ExportFormat,
    temp_path: &Path,
    cancel_requested: &Arc<AtomicBool>,
) -> Result<ExportOutcome, AppError> {
    if cancel_requested.load(Ordering::SeqCst) {
        return Ok(canceled_outcome(0));
    }

    let mut statement = match connection.prepare(sql) {
        Ok(statement) => statement,
        Err(error) => {
            if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                return Ok(canceled_outcome(0));
            }
            match error {
                rusqlite::Error::Empty => {
                    return Err(AppError::invalid_request(
                        "SQL must contain a statement.",
                    ));
                }
                rusqlite::Error::MultipleStatement => {
                    return Err(AppError::invalid_request(
                        "Only one SQL statement is allowed per export.",
                    ));
                }
                other => {
                    if split_statements(sql).len() > 1 {
                        return Err(AppError::invalid_request(
                            "Only one SQL statement is allowed per export.",
                        ));
                    }
                    return Err(map_sqlite_error(&other));
                }
            }
        }
    };

    if split_statements(sql).len() > 1 && !looks_like_trigger(sql) {
        return Err(AppError::invalid_request(
            "Only one SQL statement is allowed per export.",
        ));
    }

    if cancel_requested.load(Ordering::SeqCst) {
        return Ok(canceled_outcome(0));
    }

    let columns: Vec<String> = statement
        .columns()
        .map(|column| column.name().to_owned())
        .collect();
    let mut formatter = ExportFormatter::new(format, columns);

    let file = File::create(temp_path).map_err(|error| export_io_error(temp_path, error))?;
    let mut writer = BufWriter::with_capacity(EXPORT_BUFFER_CAPACITY, file);
    let mut buffer = Vec::with_capacity(4096);
    let mut bytes_written = 0u64;
    let mut rows_written = 0u64;

    formatter.begin(&mut buffer);
    write_buffer(&mut writer, temp_path, &buffer, &mut bytes_written)?;
    buffer.clear();

    let mut rows = match statement.query([]) {
        Ok(rows) => rows,
        Err(error) => {
            if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                return Ok(canceled_outcome(0));
            }
            return Err(map_sqlite_error(&error));
        }
    };

    let mut canceled = false;
    loop {
        if cancel_requested.load(Ordering::SeqCst) {
            interrupt_handle.interrupt();
            canceled = true;
            break;
        }
        match rows.next() {
            Ok(Some(row)) => {
                let values = decode_row(row)?;
                buffer.clear();
                formatter.write_row(&values, &mut buffer)?;
                write_buffer(&mut writer, temp_path, &buffer, &mut bytes_written)?;
                rows_written += 1;
            }
            Ok(None) => break,
            Err(error) => {
                if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                    canceled = true;
                    break;
                }
                return Err(map_sqlite_error(&error));
            }
        }
    }

    drop(rows);
    let finalize_result = statement.finalize();
    if let Err(error) = finalize_result {
        if !(canceled && is_interrupt_error(&error)) {
            return Err(map_sqlite_error(&error));
        }
    }

    if canceled {
        return Ok(canceled_outcome(rows_written));
    }

    buffer.clear();
    formatter.finish(&mut buffer);
    if !buffer.is_empty() {
        write_buffer(&mut writer, temp_path, &buffer, &mut bytes_written)?;
    }
    writer
        .flush()
        .map_err(|error| export_io_error(temp_path, error))?;

    Ok(ExportOutcome {
        canceled: false,
        rows_exported: rows_written,
        bytes_written,
        connection_healthy: true,
    })
}

fn write_buffer(
    writer: &mut BufWriter<File>,
    path: &Path,
    buffer: &[u8],
    total: &mut u64,
) -> Result<(), AppError> {
    if buffer.is_empty() {
        return Ok(());
    }
    writer
        .write_all(buffer)
        .map_err(|error| export_io_error(path, error))?;
    *total = total.saturating_add(u64::try_from(buffer.len()).unwrap_or(u64::MAX));
    Ok(())
}

fn canceled_outcome(rows_written: u64) -> ExportOutcome {
    ExportOutcome {
        canceled: true,
        rows_exported: rows_written,
        bytes_written: 0,
        connection_healthy: true,
    }
}

fn looks_like_trigger(sql: &str) -> bool {
    let lower = sql.to_ascii_lowercase();
    lower.contains("create trigger")
        || lower.contains("create temp trigger")
        || lower.contains("create temporary trigger")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::export::{temporary_export_path, TempExportGuard};
    use crate::models::CellValue;

    async fn run_export(
        connection: &Arc<Mutex<Connection>>,
        sql: &str,
        format: ExportFormat,
        temp_path: &Path,
    ) -> Result<ExportOutcome, AppError> {
        let interrupt_handle = Arc::new(connection.lock().expect("lock").get_interrupt_handle());
        export_query(
            Arc::clone(connection),
            interrupt_handle,
            sql.to_owned(),
            format,
            temp_path.to_path_buf(),
            Arc::new(AtomicBool::new(false)),
        )
        .await
    }

    fn setup_items() -> Arc<Mutex<Connection>> {
        let connection = Connection::open_in_memory().expect("open memory");
        connection
            .execute_batch(
                "CREATE TABLE items (id INTEGER, txt TEXT, note TEXT, blob BLOB);
                 INSERT INTO items (id, txt, note, blob) VALUES
                   (9223372036854775807, 'hello, \"world\"', NULL, x'deadbeef'),
                   (-9223372036854775808, '', 'line1
line2', x'');",
            )
            .expect("setup");
        Arc::new(Mutex::new(connection))
    }

    #[tokio::test]
    async fn streams_csv_with_precision_null_and_quoting() {
        let connection = setup_items();
        let temp = tempfile::tempdir().expect("tempdir");
        let destination = temp.path().join("items.csv");
        let temp_path = temporary_export_path(&destination).expect("temp path");
        let guard = TempExportGuard::new(temp_path.clone());
        let outcome = run_export(
            &connection,
            "SELECT id, txt, note, blob FROM items ORDER BY rowid",
            ExportFormat::Csv,
            guard.path(),
        )
        .await
        .expect("export csv");
        assert!(!outcome.canceled);
        assert_eq!(outcome.rows_exported, 2);
        guard.publish(&destination).expect("publish");

        let text = std::fs::read_to_string(&destination).expect("read csv");
        assert_eq!(
            text,
            concat!(
                "id,txt,note,blob\n",
                "9223372036854775807,\"hello, \"\"world\"\"\",,3q2+7w==\n",
                "-9223372036854775808,\"\",\"line1\nline2\",\"\"\n",
            )
        );
    }

    #[tokio::test]
    async fn streams_json_and_jsonl_with_precision_null_and_escaping() {
        let connection = setup_items();
        let temp = tempfile::tempdir().expect("tempdir");

        let json_destination = temp.path().join("items.json");
        let json_temp = temporary_export_path(&json_destination).expect("temp path");
        let json_guard = TempExportGuard::new(json_temp.clone());
        run_export(
            &connection,
            "SELECT id, txt, note, blob FROM items ORDER BY rowid",
            ExportFormat::Json,
            json_guard.path(),
        )
        .await
        .expect("export json");
        json_guard.publish(&json_destination).expect("publish json");

        let json = std::fs::read_to_string(&json_destination).expect("read json");
        assert_eq!(
            json,
            concat!(
                "[",
                "{\"id\":9223372036854775807,\"txt\":\"hello, \\\"world\\\"\",",
                "\"note\":null,\"blob\":\"3q2+7w==\"},",
                "{\"id\":-9223372036854775808,\"txt\":\"\",",
                "\"note\":\"line1\\nline2\",\"blob\":\"\"}",
                "]\n",
            )
        );

        let jsonl_destination = temp.path().join("items.jsonl");
        let jsonl_temp = temporary_export_path(&jsonl_destination).expect("temp path");
        let jsonl_guard = TempExportGuard::new(jsonl_temp.clone());
        run_export(
            &connection,
            "SELECT id, txt, note, blob FROM items ORDER BY rowid",
            ExportFormat::Jsonl,
            jsonl_guard.path(),
        )
        .await
        .expect("export jsonl");
        jsonl_guard
            .publish(&jsonl_destination)
            .expect("publish jsonl");
        let jsonl = std::fs::read_to_string(&jsonl_destination).expect("read jsonl");
        let lines: Vec<&str> = jsonl.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(
            lines[0],
            "{\"id\":9223372036854775807,\"txt\":\"hello, \\\"world\\\"\",\"note\":null,\"blob\":\"3q2+7w==\"}"
        );
        assert_eq!(
            lines[1],
            "{\"id\":-9223372036854775808,\"txt\":\"\",\"note\":\"line1\\nline2\",\"blob\":\"\"}"
        );
    }

    #[tokio::test]
    async fn removes_partial_file_on_runtime_error() {
        let connection = Connection::open_in_memory().expect("open memory");
        connection
            .execute_batch(
                "CREATE TABLE numbers (value INTEGER);
                 INSERT INTO numbers VALUES (1), (2), (3), (4);",
            )
            .expect("setup");
        let connection = Arc::new(Mutex::new(connection));
        let temp = tempfile::tempdir().expect("tempdir");
        let destination = temp.path().join("broken.csv");
        let temp_path = temporary_export_path(&destination).expect("temp path");
        let guard = TempExportGuard::new(temp_path.clone());

        // The malformed JSON is only evaluated on the third row, after rows 1-2
        // have already been written to the temporary file.
        let result = run_export(
            &connection,
            "SELECT CASE WHEN value = 3 THEN json_extract('not-json', '$') ELSE value END AS value \
             FROM numbers ORDER BY value",
            ExportFormat::Csv,
            guard.path(),
        )
        .await;
        assert!(result.is_err(), "runtime SQL error must fail the export");
        assert!(!temp_path.exists(), "partial temporary export must be removed");
        assert!(!destination.exists(), "destination must not be created");
    }

    #[tokio::test]
    async fn cancellation_removes_partial_file() {
        let connection = Connection::open_in_memory().expect("open memory");
        connection
            .execute_batch(
                "CREATE TABLE numbers (value INTEGER);
                 INSERT INTO numbers VALUES (1), (2), (3), (4);",
            )
            .expect("setup");
        let connection = Arc::new(Mutex::new(connection));
        let temp = tempfile::tempdir().expect("tempdir");
        let destination = temp.path().join("cancelled.json");
        let temp_path = temporary_export_path(&destination).expect("temp path");
        let guard = TempExportGuard::new(temp_path.clone());

        let interrupt_handle = Arc::new(connection.lock().expect("lock").get_interrupt_handle());
        let cancel_flag = Arc::new(AtomicBool::new(true));
        let outcome = export_query(
            Arc::clone(&connection),
            interrupt_handle,
            "SELECT value FROM numbers".to_owned(),
            ExportFormat::Json,
            guard.path().to_path_buf(),
            cancel_flag,
        )
        .await
        .expect("cancelled export");
        assert!(outcome.canceled);
        assert!(!temp_path.exists());
        assert!(!destination.exists());
    }

    #[test]
    fn export_formatter_rejects_row_width_mismatch() {
        let mut formatter = ExportFormatter::new(ExportFormat::Csv, vec!["a".to_owned()]);
        let mut out = Vec::new();
        formatter.begin(&mut out);
        let error = formatter
            .write_row(&[CellValue::Null, CellValue::Null], &mut out)
            .expect_err("width mismatch");
        assert_eq!(error.code, crate::error::ErrorCode::QueryFailed);
    }
}

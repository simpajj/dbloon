//! SQLite transactional import using a prepared parameterized INSERT inside a
//! single `BEGIN`/`COMMIT` transaction. Errors and cancellation roll back the
//! whole transaction; skip mode uses per-row savepoints.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use rusqlite::types::{Assign, ToSql};
use rusqlite::{Connection, InterruptHandle};

use crate::db::cancel::CancelFlag;
use crate::db::import::{
    stream_mapped_rows, with_row_context, Flow, ImportDriverOutcome, ImportPlan,
    ImportProgressEmitter, ImportValue,
};
use crate::db::sqlite::query::{is_interrupt_error, map_sqlite_error};
use crate::db::update::{build_insert_sql, PlaceholderStyle};
use crate::error::AppError;
use crate::models::ImportErrorMode;

const PROGRESS_HANDLER_OPS: i32 = 1_000;

/// Binds an `ImportValue` as a SQLite parameter. CSV values remain text so
/// SQLite column affinity converts them naturally; JSON booleans become 0/1
/// and exact integers bind as integers when they fit in `i64`.
pub struct SqliteImportParam<'a>(pub &'a ImportValue);

impl ToSql for SqliteImportParam<'_> {
    fn to_sql(&self, assign: Assign) -> rusqlite::Result<()> {
        match self.0 {
            ImportValue::Null => assign.assign_null(),
            ImportValue::Text(text) => assign.assign_transient_text(text),
            ImportValue::Bool(value) => assign.assign_int(i64::from(*value)),
            ImportValue::Integer(text) => match text.parse::<i64>() {
                Ok(value) => assign.assign_int(value),
                Err(_) => assign.assign_transient_text(text),
            },
            ImportValue::Float(text) => match text.parse::<f64>() {
                Ok(value) if value.is_finite() => assign.assign_real(value),
                _ => assign.assign_transient_text(text),
            },
            ImportValue::Json(text) => assign.assign_transient_text(text),
        }
    }
}

pub async fn import_table(
    connection: Arc<Mutex<Connection>>,
    interrupt_handle: Arc<InterruptHandle>,
    plan: ImportPlan,
    cancel_requested: CancelFlag,
    mut progress: ImportProgressEmitter,
) -> Result<ImportDriverOutcome, AppError> {
    tokio::task::spawn_blocking(move || {
        run_blocking(
            connection,
            interrupt_handle,
            &plan,
            cancel_requested,
            &mut progress,
        )
    })
    .await
    .map_err(|error| AppError::internal(format!("SQLite import task failed: {error}")))?
}

fn run_blocking(
    connection: Arc<Mutex<Connection>>,
    interrupt_handle: Arc<InterruptHandle>,
    plan: &ImportPlan,
    cancel_requested: CancelFlag,
    progress: &mut ImportProgressEmitter,
) -> Result<ImportDriverOutcome, AppError> {
    let mut connection = connection
        .lock()
        .map_err(|_| AppError::internal("SQLite connection lock was poisoned."))?;

    let handler_flag = Arc::clone(&cancel_requested);
    connection
        .progress_handler(
            PROGRESS_HANDLER_OPS,
            Some(move || handler_flag.load(Ordering::SeqCst)),
        )
        .map_err(|error| map_sqlite_error(&error))?;

    let result = import_inner(
        &mut connection,
        &interrupt_handle,
        plan,
        &cancel_requested,
        progress,
    );

    let _ = connection.progress_handler(0, None::<fn() -> bool>);
    result
}

fn import_inner(
    connection: &mut Connection,
    interrupt_handle: &Arc<InterruptHandle>,
    plan: &ImportPlan,
    cancel_requested: &CancelFlag,
    progress: &mut ImportProgressEmitter,
) -> Result<ImportDriverOutcome, AppError> {
    if cancel_requested.load(Ordering::SeqCst) {
        progress.emit_final(0);
        return Ok(canceled_outcome(0));
    }

    let sql = build_insert_sql(
        PlaceholderStyle::Sqlite,
        plan.schema.as_deref(),
        &plan.table,
        &plan.target_columns,
    );
    let skip_mode = matches!(plan.on_error, ImportErrorMode::Skip);
    let transaction = connection
        .transaction()
        .map_err(|error| map_sqlite_error(&error))?;

    let mut rows_processed = 0u64;
    let mut rows_imported = 0u64;
    let mut rows_skipped = 0u64;
    let mut canceled = false;

    let parse_result = {
        let mut statement = transaction
            .prepare(&sql)
            .map_err(|error| map_sqlite_error(&error))?;
        let stream_result = stream_mapped_rows(
            &plan.source,
            &plan.selectors,
            &mut |values| {
                if cancel_requested.load(Ordering::SeqCst) {
                    interrupt_handle.interrupt();
                    canceled = true;
                    return Ok(Flow::Stop);
                }
                rows_processed += 1;

                if skip_mode {
                    if let Err(error) = transaction.execute_batch("SAVEPOINT dbloon_import_row") {
                        return Err(with_row_context(
                            map_sqlite_error(&error),
                            rows_processed,
                        ));
                    }
                }

                let params: Vec<SqliteImportParam<'_>> =
                    values.iter().map(SqliteImportParam).collect();
                match statement.execute(rusqlite::params_from_iter(params)) {
                    Ok(_) => {
                        if skip_mode {
                            if let Err(error) =
                                transaction.execute_batch("RELEASE SAVEPOINT dbloon_import_row")
                            {
                                return Err(with_row_context(
                                    map_sqlite_error(&error),
                                    rows_processed,
                                ));
                            }
                        }
                        rows_imported += 1;
                    }
                    Err(error) if skip_mode => {
                        if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                            canceled = true;
                            return Ok(Flow::Stop);
                        }
                        if let Err(rollback_error) = transaction.execute_batch(
                            "ROLLBACK TO SAVEPOINT dbloon_import_row; RELEASE SAVEPOINT dbloon_import_row",
                        ) {
                            return Err(with_row_context(
                                map_sqlite_error(&rollback_error),
                                rows_processed,
                            ));
                        }
                        rows_skipped += 1;
                    }
                    Err(error) => {
                        if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                            canceled = true;
                            return Ok(Flow::Stop);
                        }
                        return Err(with_row_context(
                            map_sqlite_error(&error),
                            rows_processed,
                        ));
                    }
                }
                progress.maybe_emit(rows_processed);
                Ok(Flow::Continue)
            },
        );
        let finalize_result = statement.finalize();
        if let Err(error) = finalize_result {
            if !(canceled && is_interrupt_error(&error)) {
                if let Err(stream_error) = stream_result {
                    return Err(stream_error);
                }
                return Err(map_sqlite_error(&error));
            }
        }
        stream_result
    };

    match parse_result {
        Ok(()) if canceled => {
            let _ = transaction.rollback();
            progress.emit_final(rows_processed);
            Ok(canceled_outcome(rows_processed))
        }
        Ok(()) => {
            transaction.commit().map_err(|error| {
                let mut app_error = map_sqlite_error(&error);
                app_error.message = format!("Could not commit import: {}", app_error.message);
                app_error
            })?;
            progress.emit_final(rows_processed);
            Ok(ImportDriverOutcome {
                rows_imported,
                rows_skipped,
                rows_processed,
                canceled: false,
                used_copy: false,
            })
        }
        Err(error) => {
            let _ = transaction.rollback();
            progress.emit_final(rows_processed);
            Err(error)
        }
    }
}

fn canceled_outcome(rows_processed: u64) -> ImportDriverOutcome {
    ImportDriverOutcome {
        rows_imported: 0,
        rows_skipped: 0,
        rows_processed,
        canceled: true,
        used_copy: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::import::{preview_file_sync, validate_request};
    use crate::models::{
        ColumnMapping, ExportFormat, ImportErrorMode, ImportMode, ImportRequest, ImportResult,
    };

    fn mapping(index: usize, name: &str, target: Option<&str>) -> ColumnMapping {
        ColumnMapping {
            source_index: index,
            source_name: name.to_owned(),
            target_column: target.map(ToOwned::to_owned),
        }
    }

    fn request(
        path: &std::path::Path,
        format: ExportFormat,
        has_header: bool,
        mappings: Vec<ColumnMapping>,
    ) -> ImportRequest {
        ImportRequest {
            query_id: uuid::Uuid::new_v4().to_string(),
            connection_id: "conn".to_owned(),
            database_name: None,
            schema: None,
            table: "target".to_owned(),
            source_path: path.to_string_lossy().into_owned(),
            format,
            has_header,
            delimiter: None,
            column_mapping: mappings,
            mode: ImportMode::Transactional,
            on_error: ImportErrorMode::Rollback,
        }
    }

    async fn import_with_connection(
        connection: Arc<Mutex<Connection>>,
        request: ImportRequest,
    ) -> Result<ImportDriverOutcome, AppError> {
        let plan = validate_request(&request)?;
        let interrupt_handle = Arc::new(
            connection
                .lock()
                .expect("lock")
                .get_interrupt_handle(),
        );
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let progress = ImportProgressEmitter::new(request.query_id, None);
        import_table(connection, interrupt_handle, plan, cancel, progress).await
    }

    fn setup(connection: &Connection, sql: &str) {
        connection.execute_batch(sql).expect("setup schema");
    }

    #[tokio::test]
    async fn imports_csv_with_quoted_commas_newlines_and_skipped_columns() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("people.csv");
        std::fs::write(
            &path,
            "id,name,note,ignore\n1,\"Ada, Lovelace\",\"line1\nline2\",x\n2,\"Grace \"\"Hopper\"\"\",\"\",y\n3,Alan,,z\n",
        )
        .expect("write csv");

        let connection = Arc::new(Mutex::new(Connection::open_in_memory().expect("open")));
        setup(
            &connection.lock().expect("lock"),
            "CREATE TABLE target (id INTEGER PRIMARY KEY, full_name TEXT, note TEXT, kept TEXT)",
        );
        let mut req = request(
            &path,
            ExportFormat::Csv,
            true,
            vec![
                mapping(0, "id", Some("id")),
                mapping(1, "name", Some("full_name")),
                mapping(2, "note", Some("note")),
                mapping(3, "ignore", None),
            ],
        );
        req.table = "target".to_owned();

        let outcome = import_with_connection(Arc::clone(&connection), req)
            .await
            .expect("import csv");
        assert_eq!(outcome.rows_imported, 3);
        assert_eq!(outcome.rows_skipped, 0);
        assert!(!outcome.used_copy);

        let connection = connection.lock().expect("lock");
        let mut statement = connection
            .prepare("SELECT id, full_name, note FROM target ORDER BY id")
            .expect("prepare");
        let rows: Vec<(i64, String, Option<String>)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows");
        assert_eq!(
            rows,
            vec![
                (1, "Ada, Lovelace".to_owned(), Some("line1\nline2".to_owned())),
                (2, "Grace \"Hopper\"".to_owned(), Some(String::new())),
                (3, "Alan".to_owned(), None),
            ]
        );
    }

    #[tokio::test]
    async fn imports_json_and_jsonl_rows_with_skipped_source_keys() {
        let temp = tempfile::tempdir().expect("tempdir");
        let json_path = temp.path().join("events.json");
        std::fs::write(
            &json_path,
            r#"[{"id":1,"name":"alpha","active":true,"payload":{"a":[1,2]},"ignored":"x"},{"id":2,"name":"beta","active":false,"payload":null,"ignored":"y"}]"#,
        )
        .expect("write json");
        let jsonl_path = temp.path().join("events.jsonl");
        std::fs::write(
            &jsonl_path,
            "{\"id\":3,\"name\":\"gamma\",\"active\":true,\"payload\":[1,2]}\n{\"id\":4,\"name\":\"delta\",\"payload\":\"raw\"}\n",
        )
        .expect("write jsonl");

        let connection = Arc::new(Mutex::new(Connection::open_in_memory().expect("open")));
        setup(
            &connection.lock().expect("lock"),
            "CREATE TABLE target (id INTEGER PRIMARY KEY, name TEXT, active INTEGER, payload TEXT)",
        );

        let json_mappings = vec![
            mapping(0, "id", Some("id")),
            mapping(1, "name", Some("name")),
            mapping(2, "active", Some("active")),
            mapping(3, "payload", Some("payload")),
            mapping(4, "ignored", None),
        ];
        let outcome = import_with_connection(
            Arc::clone(&connection),
            request(&json_path, ExportFormat::Json, false, json_mappings.clone()),
        )
        .await
        .expect("import json");
        assert_eq!(outcome.rows_imported, 2);

        let outcome = import_with_connection(
            Arc::clone(&connection),
            request(&jsonl_path, ExportFormat::Jsonl, false, json_mappings),
        )
        .await
        .expect("import jsonl");
        assert_eq!(outcome.rows_imported, 2);

        let connection = connection.lock().expect("lock");
        let mut statement = connection
            .prepare("SELECT id, name, active, payload FROM target ORDER BY id")
            .expect("prepare");
        let rows: Vec<(i64, String, Option<i64>, Option<String>)> = statement
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows");
        assert_eq!(
            rows,
            vec![
                (1, "alpha".to_owned(), Some(1), Some("{\"a\":[1,2]}".to_owned())),
                (2, "beta".to_owned(), Some(0), None),
                (3, "gamma".to_owned(), Some(1), Some("[1,2]".to_owned())),
                (4, "delta".to_owned(), None, Some("raw".to_owned())),
            ]
        );
    }

    #[tokio::test]
    async fn rolls_back_atomically_on_type_and_constraint_errors() {
        let temp = tempfile::tempdir().expect("tempdir");
        let type_path = temp.path().join("types.csv");
        std::fs::write(&type_path, "id,qty\n1,10\n2,not-a-number\n").expect("write type csv");
        let constraint_path = temp.path().join("constraints.csv");
        std::fs::write(&constraint_path, "id,qty\n1,10\n2,\n").expect("write constraint csv");

        let connection = Arc::new(Mutex::new(Connection::open_in_memory().expect("open")));
        setup(
            &connection.lock().expect("lock"),
            "CREATE TABLE target (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL) STRICT",
        );
        let mappings = vec![
            mapping(0, "id", Some("id")),
            mapping(1, "qty", Some("qty")),
        ];

        let type_error = import_with_connection(
            Arc::clone(&connection),
            request(&type_path, ExportFormat::Csv, true, mappings.clone()),
        )
        .await
        .expect_err("type error must fail");
        assert_eq!(type_error.code, crate::error::ErrorCode::QueryFailed);
        assert!(type_error.message.contains("Import failed at row 2"));

        let constraint_error = import_with_connection(
            Arc::clone(&connection),
            request(&constraint_path, ExportFormat::Csv, true, mappings.clone()),
        )
        .await
        .expect_err("constraint error must fail");
        assert_eq!(constraint_error.code, crate::error::ErrorCode::QueryFailed);
        assert!(constraint_error.message.contains("Import failed at row 2"));

        let connection = connection.lock().expect("lock");
        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM target", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0, "failed imports must leave the table unchanged");
    }

    #[tokio::test]
    async fn skip_mode_rolls_back_bad_rows_with_savepoints() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("dupes.csv");
        std::fs::write(&path, "id,qty\n1,10\n1,20\n2,30\n").expect("write csv");
        let connection = Arc::new(Mutex::new(Connection::open_in_memory().expect("open")));
        setup(
            &connection.lock().expect("lock"),
            "CREATE TABLE target (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL)",
        );
        let mut req = request(
            &path,
            ExportFormat::Csv,
            true,
            vec![mapping(0, "id", Some("id")), mapping(1, "qty", Some("qty"))],
        );
        req.on_error = ImportErrorMode::Skip;

        let outcome = import_with_connection(Arc::clone(&connection), req)
            .await
            .expect("skip import");
        assert_eq!(outcome.rows_imported, 2);
        assert_eq!(outcome.rows_skipped, 1);

        let connection = connection.lock().expect("lock");
        let rows: Vec<i64> = connection
            .prepare("SELECT id FROM target ORDER BY id")
            .expect("prepare")
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows");
        assert_eq!(rows, vec![1, 2]);
    }

    #[tokio::test]
    async fn preview_command_reads_headers_and_sample_rows_without_full_load() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("preview.csv");
        std::fs::write(&path, "id,name\n1,Ada\n2,Grace\n3,Alan\n").expect("write csv");

        let preview = crate::db::import::preview_file(
            path.to_string_lossy().into_owned(),
            ExportFormat::Csv,
            true,
            None,
            Some(2),
        )
        .await
        .expect("preview");
        assert_eq!(preview.columns, vec!["id", "name"]);
        assert_eq!(
            preview.rows,
            vec![
                vec![Some("1".to_owned()), Some("Ada".to_owned())],
                vec![Some("2".to_owned()), Some("Grace".to_owned())],
            ]
        );
        assert!(preview.truncated);

        let sync_preview = preview_file_sync(&path, ExportFormat::Csv, false, None, Some(20))
            .expect("sync preview");
        assert_eq!(
            sync_preview.columns,
            vec!["column_1".to_owned(), "column_2".to_owned()]
        );
        assert_eq!(sync_preview.rows.len(), 4);
        assert_eq!(
            sync_preview.rows[0],
            vec![Some("id".to_owned()), Some("name".to_owned())]
        );
        assert!(!sync_preview.truncated);
    }

    #[tokio::test]
    async fn cancellation_rolls_back_and_returns_canceled_outcome() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("cancel.csv");
        std::fs::write(&path, "id,qty\n1,10\n2,20\n").expect("write csv");
        let connection = Arc::new(Mutex::new(Connection::open_in_memory().expect("open")));
        setup(
            &connection.lock().expect("lock"),
            "CREATE TABLE target (id INTEGER PRIMARY KEY, qty INTEGER NOT NULL)",
        );
        let req = request(
            &path,
            ExportFormat::Csv,
            true,
            vec![mapping(0, "id", Some("id")), mapping(1, "qty", Some("qty"))],
        );
        let plan = validate_request(&req).expect("plan");
        let interrupt_handle = Arc::new(connection.lock().expect("lock").get_interrupt_handle());
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let progress = ImportProgressEmitter::new(req.query_id, None);
        let outcome = import_table(
            Arc::clone(&connection),
            interrupt_handle,
            plan,
            cancel,
            progress,
        )
        .await
        .expect("canceled import");
        assert!(outcome.canceled);
        assert_eq!(outcome.rows_imported, 0);
        let count: i64 = connection
            .lock()
            .expect("lock")
            .query_row("SELECT COUNT(*) FROM target", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0);
    }

    // Ensure the result shape stays aligned with the IPC model users see.
    #[test]
    fn import_result_model_fields_are_stable() {
        let result = ImportResult {
            query_id: "q".to_owned(),
            rows_imported: 2,
            rows_skipped: 1,
            elapsed_ms: 5,
            canceled: false,
            used_copy: false,
        };
        assert_eq!(result.rows_imported, 2);
    }
}

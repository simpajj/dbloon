//! SQLite query execution with streaming, progress-handler cancellation, and
//! row-cap interruption.

use rusqlite::{Connection, InterruptHandle};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

use crate::db::cancel::CancelFlag;
use crate::db::sqlite::update::SqliteCellParam;
use crate::db::sqlite::value::decode_row;
use crate::db::DriverOutcome;
use crate::error::{AppError, ErrorCode};
use crate::models::query::{QueryEvent, QueryId, QueryParam};
use crate::models::{CellValue, ColumnMeta};
use crate::util::batching::BatchBuilder;
use crate::util::params::{prepare_query, PlaceholderStyle};
use crate::util::sql::split_statements;

const PROGRESS_HANDLER_OPS: i32 = 1_000;

#[allow(clippy::too_many_arguments)]
pub async fn execute_query(
    connection: Arc<Mutex<Connection>>,
    interrupt_handle: Arc<InterruptHandle>,
    query_id: QueryId,
    sql: String,
    params: Option<Vec<QueryParam>>,
    row_cap: u32,
    cancel_requested: CancelFlag,
    sender: mpsc::Sender<QueryEvent>,
) -> DriverOutcome {
    let bound = match prepare_query(&sql, params.as_deref(), PlaceholderStyle::Sqlite) {
        Ok(bound) => bound,
        Err(error) => return DriverOutcome::Failed(error),
    };
    let blocking_sender = sender.clone();
    let result = tokio::task::spawn_blocking(move || {
        run_blocking(
            connection,
            interrupt_handle,
            query_id,
            bound.sql,
            bound.values,
            row_cap,
            cancel_requested,
            blocking_sender,
        )
    })
    .await;

    match result {
        Ok(outcome) => outcome,
        Err(error) => DriverOutcome::Failed(AppError::internal(format!(
            "SQLite query task failed to complete: {error}"
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
fn run_blocking(
    connection: Arc<Mutex<Connection>>,
    interrupt_handle: Arc<InterruptHandle>,
    query_id: QueryId,
    sql: String,
    values: Vec<CellValue>,
    row_cap: u32,
    cancel_requested: CancelFlag,
    sender: mpsc::Sender<QueryEvent>,
) -> DriverOutcome {
    let mut connection = match connection.lock() {
        Ok(connection) => connection,
        Err(_) => {
            return DriverOutcome::Failed(AppError::internal(
                "SQLite connection lock was poisoned.",
            ));
        }
    };

    let handler_flag = Arc::clone(&cancel_requested);
    if let Err(error) = connection.progress_handler(
        PROGRESS_HANDLER_OPS,
        Some(move || handler_flag.load(Ordering::SeqCst)),
    ) {
        return DriverOutcome::Failed(map_sqlite_error(&error));
    }

    let outcome = execute_inner(
        &mut connection,
        &interrupt_handle,
        &query_id,
        &sql,
        &values,
        row_cap,
        &cancel_requested,
        &sender,
    );

    // Always clear the progress handler, including after errors.
    let _ = connection.progress_handler(0, None::<fn() -> bool>);
    outcome
}

#[allow(clippy::too_many_arguments)]
fn execute_inner(
    connection: &mut Connection,
    interrupt_handle: &Arc<InterruptHandle>,
    query_id: &str,
    sql: &str,
    values: &[CellValue],
    row_cap: u32,
    cancel_requested: &Arc<AtomicBool>,
    sender: &mpsc::Sender<QueryEvent>,
) -> DriverOutcome {
    if cancel_requested.load(Ordering::SeqCst) {
        return canceled_outcome(0);
    }

    let mut statement = match connection.prepare(sql) {
        Ok(statement) => statement,
        Err(error) => {
            if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                return canceled_outcome(0);
            }
            match error {
                rusqlite::Error::Empty => {
                    return DriverOutcome::Failed(AppError::invalid_request(
                        "SQL must contain a statement.",
                    ));
                }
                rusqlite::Error::MultipleStatement => {
                    return DriverOutcome::Failed(AppError::invalid_request(
                        "Only one SQL statement is allowed per execution.",
                    ));
                }
                other => {
                    // A trailing script such as "SELECT 1; garbage" makes
                    // rusqlite's explicit tail preparation fail with a syntax
                    // error rather than `MultipleStatement`. Treat extra
                    // non-comment SQL as an invalid single-statement request.
                    if split_statements(sql).len() > 1 {
                        return DriverOutcome::Failed(AppError::invalid_request(
                            "Only one SQL statement is allowed per execution.",
                        ));
                    }
                    return DriverOutcome::Failed(map_sqlite_error(&other));
                }
            }
        }
    };

    // `rusqlite::Connection::prepare` explicitly re-prepares the unconsumed
    // SQL tail after the first statement: trailing whitespace, semicolons, and
    // comments are accepted, while a second statement (or tail syntax error)
    // fails preparation above. This check guards against any trailing script
    // that the splitter can prove is separate.
    if split_statements(sql).len() > 1 && !looks_like_trigger(sql) {
        return DriverOutcome::Failed(AppError::invalid_request(
            "Only one SQL statement is allowed per execution.",
        ));
    }

    if cancel_requested.load(Ordering::SeqCst) {
        return canceled_outcome(0);
    }

    let columns: Vec<ColumnMeta> = statement
        .columns()
        .map(|column| ColumnMeta {
            name: column.name().to_owned(),
            type_name: column.decl_type().unwrap_or("").to_owned(),
            type_oid: None,
            nullable: None,
            primary_key: false,
        })
        .collect();

    if sender
        .blocking_send(QueryEvent::Started {
            query_id: query_id.to_owned(),
            columns,
        })
        .is_err()
    {
        interrupt_handle.interrupt();
        return DriverOutcome::ChannelClosed;
    }

    let readonly = statement.readonly();
    let params: Vec<SqliteCellParam<'_>> = values.iter().map(SqliteCellParam).collect();
    let mut rows = match statement.query(rusqlite::params_from_iter(params)) {
        Ok(rows) => rows,
        Err(error) => {
            if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                return canceled_outcome(0);
            }
            return DriverOutcome::Failed(map_sqlite_error(&error));
        }
    };

    let mut builder = BatchBuilder::new(query_id.to_owned());
    let mut fetched_rows: u64 = 0;
    let mut sent_rows: u64 = 0;
    let end;

    'rows_loop: loop {
        if cancel_requested.load(Ordering::SeqCst) {
            interrupt_handle.interrupt();
            end = LoopEnd::Canceled;
            break;
        }

        if fetched_rows >= u64::from(row_cap) {
            match rows.next() {
                Ok(None) => {
                    end = LoopEnd::Completed;
                    break;
                }
                Ok(Some(_extra_row)) => {
                    // Row cap abort: interrupt upstream and consume the
                    // interrupt so the statement is reset/finalized cleanly.
                    interrupt_handle.interrupt();
                    match rows.next() {
                        Ok(_) => {}
                        Err(error) if is_interrupt_error(&error) => {}
                        Err(error) => {
                            end = LoopEnd::Failed(map_sqlite_error(&error));
                            break;
                        }
                    }
                    end = LoopEnd::Truncated;
                    break;
                }
                Err(error) => {
                    if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                        end = LoopEnd::Canceled;
                        break;
                    }
                    end = LoopEnd::Failed(map_sqlite_error(&error));
                    break;
                }
            }
        }

        match rows.next() {
            Ok(Some(row)) => {
                let values = match decode_row(row) {
                    Ok(values) => values,
                    Err(error) => {
                        end = LoopEnd::Failed(error);
                        break;
                    }
                };
                fetched_rows += 1;
                for batch in builder.push(values) {
                    let batch_rows = batch.rows.len() as u64;
                    if sender.blocking_send(QueryEvent::Batch { batch }).is_err() {
                        interrupt_handle.interrupt();
                        let _ = rows.next();
                        end = LoopEnd::ChannelClosed;
                        break 'rows_loop;
                    }
                    sent_rows += batch_rows;
                }
            }
            Ok(None) => {
                end = LoopEnd::Completed;
                break;
            }
            Err(error) => {
                if is_interrupt_error(&error) && cancel_requested.load(Ordering::SeqCst) {
                    end = LoopEnd::Canceled;
                    break;
                }
                end = LoopEnd::Failed(map_sqlite_error(&error));
                break;
            }
        }
    }

    drop(rows);

    let rows_affected = if matches!(end, LoopEnd::Completed) && !readonly {
        Some(connection.changes().to_string())
    } else {
        None
    };

    let finalize_result = statement.finalize();
    let mut connection_healthy = true;
    if let Err(error) = &finalize_result {
        if is_interrupt_error(error)
            && matches!(
                end,
                LoopEnd::Canceled | LoopEnd::Truncated | LoopEnd::ChannelClosed
            )
        {
            // Expected abort of an interrupted statement.
        } else {
            connection_healthy = false;
        }
    }

    if let LoopEnd::Failed(error) = end {
        return DriverOutcome::Failed(error);
    }
    if matches!(end, LoopEnd::ChannelClosed) {
        return DriverOutcome::ChannelClosed;
    }

    if let Some(batch) = builder.finish() {
        let batch_rows = batch.rows.len() as u64;
        if sender.blocking_send(QueryEvent::Batch { batch }).is_err() {
            interrupt_handle.interrupt();
            return DriverOutcome::ChannelClosed;
        }
        sent_rows += batch_rows;
    }

    match end {
        LoopEnd::Completed => DriverOutcome::Finished {
            canceled: false,
            truncated: false,
            rows_returned: sent_rows,
            rows_affected,
            connection_healthy,
        },
        LoopEnd::Canceled => DriverOutcome::Finished {
            canceled: true,
            truncated: false,
            rows_returned: sent_rows,
            rows_affected: None,
            connection_healthy,
        },
        LoopEnd::Truncated => DriverOutcome::Finished {
            canceled: false,
            truncated: true,
            rows_returned: sent_rows,
            rows_affected: None,
            connection_healthy,
        },
        LoopEnd::Failed(_) | LoopEnd::ChannelClosed => unreachable!(),
    }
}

fn canceled_outcome(rows_returned: u64) -> DriverOutcome {
    DriverOutcome::Finished {
        canceled: true,
        truncated: false,
        rows_returned,
        rows_affected: None,
        connection_healthy: true,
    }
}

fn looks_like_trigger(sql: &str) -> bool {
    let lower = sql.to_ascii_lowercase();
    lower.contains("create trigger")
        || lower.contains("create temp trigger")
        || lower.contains("create temporary trigger")
}

#[derive(Debug)]
enum LoopEnd {
    Completed,
    Canceled,
    Truncated,
    Failed(AppError),
    ChannelClosed,
}

pub fn is_interrupt_error(error: &rusqlite::Error) -> bool {
    match error {
        rusqlite::Error::SqliteFailure(ffi_error, _) => {
            ffi_error.extended_code.get() & 0xff == rusqlite::ffi::SQLITE_INTERRUPT
        }
        _ => false,
    }
}

pub fn map_sqlite_error(error: &rusqlite::Error) -> AppError {
    match error {
        rusqlite::Error::Empty => AppError::invalid_request("SQL must contain a statement."),
        rusqlite::Error::MultipleStatement => {
            AppError::invalid_request("Only one SQL statement is allowed per execution.")
        }
        rusqlite::Error::SqliteFailure(ffi_error, description) => {
            let message = description.clone().unwrap_or_else(|| error.to_string());
            let mut app_error = AppError::new(ErrorCode::QueryFailed, message);
            app_error.native_code = Some(i64::from(ffi_error.extended_code.get()));
            app_error
        }
        other => AppError::new(ErrorCode::QueryFailed, other.to_string()),
    }
}

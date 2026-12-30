//! PostgreSQL query execution with streaming, row caps, and cancellation.

use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{Stream, StreamExt, TryStreamExt};
use tokio::sync::mpsc;
use tokio_postgres::error::SqlState;
use tokio_postgres::types::ToSql;
use tokio_postgres::{CancelToken, Client, Column, Error as PgError, Row, SimpleQueryMessage};

use crate::db::cancel::CancelFlag;
use crate::db::postgres::tls::PgTlsFactory;
use crate::db::postgres::update::PgCellParam;
use crate::db::postgres::value::{
    decode_binary_value, decode_text_value, supports_binary, RawBytes,
};
use crate::db::DriverOutcome;
use crate::error::{AppError, ErrorCode};
use crate::models::query::{QueryEvent, QueryId, QueryParam};
use crate::models::CellValue;
use crate::models::ColumnMeta;
use crate::util::batching::BatchBuilder;
use crate::util::params::{prepare_query, PlaceholderStyle};
use crate::util::sql::{leading_keyword, split_statements};

const DRAIN_TIMEOUT_SECS: u64 = 5;

#[allow(clippy::too_many_arguments)]
pub async fn execute_query(
    client: Arc<Client>,
    cancel_token: CancelToken,
    tls: PgTlsFactory,
    query_id: QueryId,
    sql: String,
    params: Option<Vec<QueryParam>>,
    row_cap: u32,
    cancel_requested: CancelFlag,
    sender: mpsc::Sender<QueryEvent>,
) -> DriverOutcome {
    match split_statements(&sql).len() {
        0 => {
            return DriverOutcome::Failed(AppError::invalid_request(
                "SQL must contain a statement.",
            ));
        }
        1 => {}
        _ => {
            return DriverOutcome::Failed(AppError::invalid_request(
                "Only one SQL statement is allowed per execution.",
            ));
        }
    }

    let bound = match prepare_query(&sql, params.as_deref(), PlaceholderStyle::Postgres) {
        Ok(bound) => bound,
        Err(error) => return DriverOutcome::Failed(error),
    };
    let sql = bound.sql;
    let values = bound.values;

    if cancel_requested.load(Ordering::SeqCst) {
        return canceled_outcome(0);
    }

    let statement = match client.prepare(&sql).await {
        Ok(statement) => statement,
        Err(error) => {
            if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                return canceled_outcome(0);
            }
            return DriverOutcome::Failed(map_pg_error(&error));
        }
    };

    if cancel_requested.load(Ordering::SeqCst) {
        return canceled_outcome(0);
    }

    let columns: Vec<ColumnMeta> = statement
        .columns()
        .iter()
        .map(|column| ColumnMeta {
            name: column.name().to_owned(),
            type_name: column.type_().name().to_owned(),
            type_oid: Some(column.type_().oid()),
            nullable: None,
            primary_key: false,
        })
        .collect();
    let use_text_mode = statement
        .columns()
        .iter()
        .any(|column| !supports_binary(column.type_()));

    if sender
        .send(QueryEvent::Started {
            query_id: query_id.clone(),
            columns,
        })
        .await
        .is_err()
    {
        trigger_pg_cancel(&tls, &cancel_token).await;
        return DriverOutcome::ChannelClosed;
    }

    if use_text_mode && values.is_empty() {
        execute_text_mode(
            &client,
            &tls,
            &cancel_token,
            &query_id,
            &sql,
            &statement,
            row_cap,
            &cancel_requested,
            &sender,
        )
        .await
    } else {
        execute_binary_mode(
            &client,
            &tls,
            &cancel_token,
            &query_id,
            &sql,
            &statement,
            &values,
            row_cap,
            &cancel_requested,
            &sender,
        )
        .await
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

#[allow(clippy::too_many_arguments)]
async fn execute_binary_mode(
    client: &Client,
    tls: &PgTlsFactory,
    cancel_token: &CancelToken,
    query_id: &str,
    sql: &str,
    statement: &tokio_postgres::Statement,
    values: &[CellValue],
    row_cap: u32,
    cancel_requested: &Arc<AtomicBool>,
    sender: &mpsc::Sender<QueryEvent>,
) -> DriverOutcome {
    let pg_params: Vec<PgCellParam<'_>> = values.iter().map(PgCellParam).collect();
    let param_refs: Vec<&(dyn ToSql + Sync)> = pg_params
        .iter()
        .map(|param| param as &(dyn ToSql + Sync))
        .collect();
    let stream = match client.query_raw(statement, param_refs.iter().copied()).await {
        Ok(stream) => stream,
        Err(error) => {
            if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                return canceled_outcome(0);
            }
            return DriverOutcome::Failed(map_pg_error(&error));
        }
    };
    let mut stream = std::pin::pin!(stream);

    let mut builder = BatchBuilder::new(query_id.to_owned());
    let mut fetched_rows: u64 = 0;
    let mut sent_rows: u64 = 0;
    let mut command_rows: Option<u64> = None;
    let mut connection_healthy = true;
    let end;

    'loop_label: loop {
        if cancel_requested.load(Ordering::SeqCst) {
            end = LoopEnd::Canceled;
            break;
        }

        match stream.try_next().await {
            Ok(Some(row)) => {
                if fetched_rows >= u64::from(row_cap) {
                    end = LoopEnd::Truncated;
                    break;
                }
                let values = match decode_binary_row(&row) {
                    Ok(values) => values,
                    Err(error) => return DriverOutcome::Failed(error),
                };
                fetched_rows += 1;
                for batch in builder.push(values) {
                    let batch_rows = batch.rows.len() as u64;
                    if sender.send(QueryEvent::Batch { batch }).await.is_err() {
                        trigger_pg_cancel(tls, cancel_token).await;
                        let drain = drain_stream(stream.as_mut()).await;
                        let _ = drain;
                        return DriverOutcome::ChannelClosed;
                    }
                    sent_rows += batch_rows;
                }
            }
            Ok(None) => {
                command_rows = stream.rows_affected();
                end = LoopEnd::Completed;
                break;
            }
            Err(error) => {
                if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                    end = LoopEnd::Canceled;
                    break 'loop_label;
                }
                return DriverOutcome::Failed(map_pg_error(&error));
            }
        }
    }

    match &end {
        LoopEnd::Canceled => {
            let drain = drain_stream(stream.as_mut()).await;
            if !drain.healthy {
                connection_healthy = false;
            }
        }
        LoopEnd::Truncated => {
            trigger_pg_cancel(tls, cancel_token).await;
            let drain = drain_stream(stream.as_mut()).await;
            if !drain.healthy {
                connection_healthy = false;
            }
        }
        LoopEnd::Completed => {}
    }

    if let Some(batch) = builder.finish() {
        let batch_rows = batch.rows.len() as u64;
        if sender.send(QueryEvent::Batch { batch }).await.is_err() {
            return DriverOutcome::ChannelClosed;
        }
        sent_rows += batch_rows;
    }

    match end {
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
        LoopEnd::Completed => DriverOutcome::Finished {
            canceled: false,
            truncated: false,
            rows_returned: sent_rows,
            rows_affected: rows_affected_for_pg(sql, statement.columns(), command_rows),
            connection_healthy,
        },
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_text_mode(
    client: &Client,
    tls: &PgTlsFactory,
    cancel_token: &CancelToken,
    query_id: &str,
    sql: &str,
    statement: &tokio_postgres::Statement,
    row_cap: u32,
    cancel_requested: &Arc<AtomicBool>,
    sender: &mpsc::Sender<QueryEvent>,
) -> DriverOutcome {
    let stream = match client.simple_query_raw(sql).await {
        Ok(stream) => stream,
        Err(error) => {
            if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                return canceled_outcome(0);
            }
            return DriverOutcome::Failed(map_pg_error(&error));
        }
    };
    let mut stream = std::pin::pin!(stream);

    let columns = statement.columns();
    let mut builder = BatchBuilder::new(query_id.to_owned());
    let mut fetched_rows: u64 = 0;
    let mut sent_rows: u64 = 0;
    let mut command_rows: Option<u64> = None;
    let mut connection_healthy = true;
    let end;

    loop {
        if cancel_requested.load(Ordering::SeqCst) {
            end = LoopEnd::Canceled;
            break;
        }

        match stream.try_next().await {
            Ok(Some(SimpleQueryMessage::RowDescription(_))) => continue,
            Ok(Some(SimpleQueryMessage::CommandComplete(rows))) => {
                command_rows = Some(rows);
            }
            Ok(Some(SimpleQueryMessage::Row(row))) => {
                if fetched_rows >= u64::from(row_cap) {
                    end = LoopEnd::Truncated;
                    break;
                }
                let values = match decode_text_row(&row, columns) {
                    Ok(values) => values,
                    Err(error) => return DriverOutcome::Failed(error),
                };
                fetched_rows += 1;
                for batch in builder.push(values) {
                    let batch_rows = batch.rows.len() as u64;
                    if sender.send(QueryEvent::Batch { batch }).await.is_err() {
                        trigger_pg_cancel(tls, cancel_token).await;
                        let _ = drain_stream(stream.as_mut()).await;
                        return DriverOutcome::ChannelClosed;
                    }
                    sent_rows += batch_rows;
                }
            }
            Ok(None) => {
                end = LoopEnd::Completed;
                break;
            }
            Ok(Some(_)) => continue,
            Err(error) => {
                if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                    end = LoopEnd::Canceled;
                    break;
                }
                return DriverOutcome::Failed(map_pg_error(&error));
            }
        }
    }

    match &end {
        LoopEnd::Canceled => {
            let drain = drain_stream(stream.as_mut()).await;
            if !drain.healthy {
                connection_healthy = false;
            }
        }
        LoopEnd::Truncated => {
            trigger_pg_cancel(tls, cancel_token).await;
            let drain = drain_stream(stream.as_mut()).await;
            if !drain.healthy {
                connection_healthy = false;
            }
        }
        LoopEnd::Completed => {}
    }

    if let Some(batch) = builder.finish() {
        let batch_rows = batch.rows.len() as u64;
        if sender.send(QueryEvent::Batch { batch }).await.is_err() {
            return DriverOutcome::ChannelClosed;
        }
        sent_rows += batch_rows;
    }

    match end {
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
        LoopEnd::Completed => DriverOutcome::Finished {
            canceled: false,
            truncated: false,
            rows_returned: sent_rows,
            rows_affected: rows_affected_for_pg(sql, columns, command_rows),
            connection_healthy,
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoopEnd {
    Completed,
    Canceled,
    Truncated,
}

pub(crate) fn decode_binary_row(row: &Row) -> Result<Vec<CellValue>, AppError> {
    let mut cells = Vec::with_capacity(row.len());
    for (index, column) in row.columns().iter().enumerate() {
        let raw: Option<RawBytes> = row.try_get(index).map_err(|error| {
            AppError::new(
                ErrorCode::QueryFailed,
                format!("Could not read column '{}': {error}", column.name()),
            )
        })?;
        let raw_bytes = raw.as_ref().map(|bytes| bytes.0.as_slice());
        let value = match decode_binary_value(column.type_(), raw_bytes) {
            Ok(value) => value,
            // Parameterized queries necessarily use the extended protocol,
            // which returns binary format. For OIDs outside our strict decoder
            // set (normally handled via simple-query text output), fall back to
            // the raw bytes interpreted as UTF-8 text.
            Err(_) if !supports_binary(column.type_()) => match raw_bytes {
                Some(bytes) => CellValue::Text(String::from_utf8_lossy(bytes).into_owned()),
                None => CellValue::Null,
            },
            Err(error) => return Err(error),
        };
        cells.push(value);
    }
    Ok(cells)
}

pub(crate) fn decode_text_row(
    row: &tokio_postgres::SimpleQueryRow,
    columns: &[Column],
) -> Result<Vec<CellValue>, AppError> {
    if row.len() != columns.len() {
        return Err(AppError::new(
            ErrorCode::QueryFailed,
            "PostgreSQL returned an unexpected column count.",
        ));
    }
    let mut cells = Vec::with_capacity(columns.len());
    for (index, column) in columns.iter().enumerate() {
        let value = row.try_get(index).map_err(|error| {
            AppError::new(
                ErrorCode::QueryFailed,
                format!("Could not read column '{}': {error}", column.name()),
            )
        })?;
        cells.push(decode_text_value(column.type_(), value));
    }
    Ok(cells)
}

pub(crate) struct DrainResult {
    pub healthy: bool,
}

pub(crate) async fn drain_stream<S, T>(mut stream: Pin<&mut S>) -> DrainResult
where
    S: Stream<Item = Result<T, PgError>> + ?Sized,
{
    let mut healthy = true;
    loop {
        match tokio::time::timeout(
            Duration::from_secs(DRAIN_TIMEOUT_SECS),
            stream.as_mut().next(),
        )
        .await
        {
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(error))) => {
                if is_query_canceled(&error) {
                    continue;
                }
                healthy = false;
                break;
            }
            Ok(None) => break,
            Err(_) => {
                healthy = false;
                break;
            }
        }
    }
    DrainResult { healthy }
}

pub(crate) async fn trigger_pg_cancel(tls: &PgTlsFactory, cancel_token: &CancelToken) {
    let _ = tokio::time::timeout(
        Duration::from_secs(DRAIN_TIMEOUT_SECS),
        tls.cancel_query(cancel_token),
    )
    .await;
}

pub(crate) fn is_query_canceled(error: &PgError) -> bool {
    error
        .code()
        .is_some_and(|code| *code == SqlState::QUERY_CANCELED || code.code() == "57014")
}

fn rows_affected_for_pg(
    sql: &str,
    columns: &[Column],
    command_rows: Option<u64>,
) -> Option<String> {
    let keyword = leading_keyword(sql).unwrap_or_default();
    let is_dml = matches!(keyword.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE");
    if is_dml {
        command_rows.map(|rows| rows.to_string())
    } else if columns.is_empty() {
        None
    } else {
        // Ordinary row-returning SELECT/SHOW/EXPLAIN/VALUES queries do not
        // report an affected-row count.
        None
    }
}

pub fn map_pg_error(error: &PgError) -> AppError {
    if let Some(db_error) = error.as_db_error() {
        let mut app_error = AppError::new(ErrorCode::QueryFailed, db_error.message());
        app_error.sql_state = Some(db_error.code().code().to_owned());
        app_error.detail = db_error.detail().map(ToOwned::to_owned);
        app_error.hint = db_error.hint().map(ToOwned::to_owned);
        app_error.position = db_error.position().map(|position| match position {
            tokio_postgres::error::ErrorPosition::Original(position) => *position,
            tokio_postgres::error::ErrorPosition::Internal { position, .. } => *position,
        });
        app_error
    } else {
        AppError::new(ErrorCode::QueryFailed, error.to_string())
    }
}

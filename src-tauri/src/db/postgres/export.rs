//! PostgreSQL streaming export to a temporary file.
//!
//! Rows are streamed from `query_raw` / `simple_query_raw` and written through
//! a buffered async file writer; no full result set is held in memory.

use std::path::Path;
use std::sync::atomic::Ordering;

use futures_util::TryStreamExt;
use tokio::io::{AsyncWriteExt, BufWriter};
use tokio_postgres::types::ToSql;
use tokio_postgres::{CancelToken, Client, SimpleQueryMessage};

use crate::db::cancel::CancelFlag;
use crate::db::export::{export_io_error, ExportFormatter, ExportOutcome};
use crate::db::postgres::query::{
    decode_binary_row, decode_text_row, drain_stream, is_query_canceled, map_pg_error,
    trigger_pg_cancel,
};
use crate::db::postgres::tls::PgTlsFactory;
use crate::db::postgres::value::supports_binary;
use crate::error::AppError;
use crate::models::ExportFormat;
use crate::util::sql::split_statements;

const EXPORT_BUFFER_CAPACITY: usize = 64 * 1024;

pub async fn export_query(
    client: &Client,
    cancel_token: &CancelToken,
    tls: &PgTlsFactory,
    sql: String,
    format: ExportFormat,
    temp_path: &Path,
    cancel_requested: CancelFlag,
) -> Result<ExportOutcome, AppError> {
    let result = run_export(
        client,
        cancel_token,
        tls,
        &sql,
        format,
        temp_path,
        &cancel_requested,
    )
    .await;

    let should_cleanup = match &result {
        Ok(outcome) => outcome.canceled,
        Err(_) => true,
    };
    if should_cleanup {
        let _ = tokio::fs::remove_file(temp_path).await;
    }
    result
}

#[allow(clippy::too_many_arguments)]
async fn run_export(
    client: &Client,
    cancel_token: &CancelToken,
    tls: &PgTlsFactory,
    sql: &str,
    format: ExportFormat,
    temp_path: &Path,
    cancel_requested: &CancelFlag,
) -> Result<ExportOutcome, AppError> {
    match split_statements(sql).len() {
        0 => {
            return Err(AppError::invalid_request(
                "SQL must contain a statement.",
            ));
        }
        1 => {}
        _ => {
            return Err(AppError::invalid_request(
                "Only one SQL statement is allowed per export.",
            ));
        }
    }

    if cancel_requested.load(Ordering::SeqCst) {
        return Ok(canceled_outcome(0));
    }

    let statement = match client.prepare(sql).await {
        Ok(statement) => statement,
        Err(error) => {
            if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                return Ok(canceled_outcome(0));
            }
            return Err(map_pg_error(&error));
        }
    };

    if cancel_requested.load(Ordering::SeqCst) {
        return Ok(canceled_outcome(0));
    }

    let columns = statement.columns();
    let column_names: Vec<String> = columns
        .iter()
        .map(|column| column.name().to_owned())
        .collect();
    let use_text_mode = columns
        .iter()
        .any(|column| !supports_binary(column.type_()));
    let mut formatter = ExportFormatter::new(format, column_names);

    let file = tokio::fs::File::create(temp_path)
        .await
        .map_err(|error| export_io_error(temp_path, error))?;
    let mut writer = BufWriter::with_capacity(EXPORT_BUFFER_CAPACITY, file);
    let mut buffer = Vec::with_capacity(4096);
    let mut bytes_written = 0u64;

    formatter.begin(&mut buffer);
    write_buffer(&mut writer, temp_path, &buffer, &mut bytes_written).await?;
    buffer.clear();

    let (canceled, rows_written, connection_healthy) = if use_text_mode {
        export_text_rows(
            client,
            cancel_token,
            tls,
            sql,
            columns,
            cancel_requested,
            &mut writer,
            &mut formatter,
            &mut buffer,
            &mut bytes_written,
            temp_path,
        )
        .await?
    } else {
        export_binary_rows(
            client,
            cancel_token,
            tls,
            &statement,
            cancel_requested,
            &mut writer,
            &mut formatter,
            &mut buffer,
            &mut bytes_written,
            temp_path,
        )
        .await?
    };

    if canceled {
        return Ok(ExportOutcome {
            canceled: true,
            rows_exported: rows_written,
            bytes_written: 0,
            connection_healthy,
        });
    }

    buffer.clear();
    formatter.finish(&mut buffer);
    if !buffer.is_empty() {
        write_buffer(&mut writer, temp_path, &buffer, &mut bytes_written).await?;
    }
    writer
        .flush()
        .await
        .map_err(|error| export_io_error(temp_path, error))?;

    Ok(ExportOutcome {
        canceled: false,
        rows_exported: rows_written,
        bytes_written,
        connection_healthy,
    })
}

#[allow(clippy::too_many_arguments)]
async fn export_binary_rows(
    client: &Client,
    cancel_token: &CancelToken,
    tls: &PgTlsFactory,
    statement: &tokio_postgres::Statement,
    cancel_requested: &CancelFlag,
    writer: &mut BufWriter<tokio::fs::File>,
    formatter: &mut ExportFormatter,
    buffer: &mut Vec<u8>,
    bytes_written: &mut u64,
    temp_path: &Path,
) -> Result<(bool, u64, bool), AppError> {
    let params: [&(dyn ToSql + Sync); 0] = [];
    let stream = match client.query_raw(statement, params).await {
        Ok(stream) => stream,
        Err(error) => {
            if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                return Ok((true, 0, true));
            }
            return Err(map_pg_error(&error));
        }
    };
    let mut stream = std::pin::pin!(stream);
    let mut rows_written = 0u64;
    let mut canceled = false;
    let mut connection_healthy = true;

    loop {
        if cancel_requested.load(Ordering::SeqCst) {
            canceled = true;
            break;
        }
        match stream.try_next().await {
            Ok(Some(row)) => {
                let values = decode_binary_row(&row)?;
                buffer.clear();
                formatter.write_row(&values, buffer)?;
                write_buffer(writer, temp_path, buffer, bytes_written).await?;
                rows_written += 1;
            }
            Ok(None) => break,
            Err(error) => {
                if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                    canceled = true;
                    break;
                }
                return Err(map_pg_error(&error));
            }
        }
    }

    if canceled {
        trigger_pg_cancel(tls, cancel_token).await;
        let drain = drain_stream(stream.as_mut()).await;
        if !drain.healthy {
            connection_healthy = false;
        }
    }

    Ok((canceled, rows_written, connection_healthy))
}

#[allow(clippy::too_many_arguments)]
async fn export_text_rows(
    client: &Client,
    cancel_token: &CancelToken,
    tls: &PgTlsFactory,
    sql: &str,
    columns: &[tokio_postgres::Column],
    cancel_requested: &CancelFlag,
    writer: &mut BufWriter<tokio::fs::File>,
    formatter: &mut ExportFormatter,
    buffer: &mut Vec<u8>,
    bytes_written: &mut u64,
    temp_path: &Path,
) -> Result<(bool, u64, bool), AppError> {
    let stream = match client.simple_query_raw(sql).await {
        Ok(stream) => stream,
        Err(error) => {
            if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                return Ok((true, 0, true));
            }
            return Err(map_pg_error(&error));
        }
    };
    let mut stream = std::pin::pin!(stream);
    let mut rows_written = 0u64;
    let mut canceled = false;
    let mut connection_healthy = true;

    loop {
        if cancel_requested.load(Ordering::SeqCst) {
            canceled = true;
            break;
        }
        match stream.try_next().await {
            Ok(Some(SimpleQueryMessage::RowDescription(_))) => continue,
            Ok(Some(SimpleQueryMessage::CommandComplete(_))) => continue,
            Ok(Some(SimpleQueryMessage::Row(row))) => {
                let values = decode_text_row(&row, columns)?;
                buffer.clear();
                formatter.write_row(&values, buffer)?;
                write_buffer(writer, temp_path, buffer, bytes_written).await?;
                rows_written += 1;
            }
            Ok(Some(_)) => continue,
            Ok(None) => break,
            Err(error) => {
                if is_query_canceled(&error) && cancel_requested.load(Ordering::SeqCst) {
                    canceled = true;
                    break;
                }
                return Err(map_pg_error(&error));
            }
        }
    }

    if canceled {
        trigger_pg_cancel(tls, cancel_token).await;
        let drain = drain_stream(stream.as_mut()).await;
        if !drain.healthy {
            connection_healthy = false;
        }
    }

    Ok((canceled, rows_written, connection_healthy))
}

async fn write_buffer(
    writer: &mut BufWriter<tokio::fs::File>,
    path: &Path,
    buffer: &[u8],
    total: &mut u64,
) -> Result<(), AppError> {
    if buffer.is_empty() {
        return Ok(());
    }
    writer
        .write_all(buffer)
        .await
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


//! PostgreSQL table import.
//!
//! CSV imports opted into `ImportMode::UseCopy` (with rollback error handling)
//! stream mapped rows into `COPY "schema"."table" ("col", ...) FROM STDIN WITH
//! (FORMAT csv)`. JSON/JSONL, skip-mode, and transactional imports stream
//! batches of parameterized `INSERT`s inside one transaction.

use std::error::Error;
use std::fmt;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use bytes::{Bytes, BytesMut};
use futures_util::SinkExt;
use tokio_postgres::types::{Format, IsNull, ToSql, Type};
use tokio_postgres::Client;

use crate::db::cancel::CancelFlag;
use crate::db::import::{
    encode_copy_csv_row, spawn_row_batches, with_row_context, ImportDriverOutcome, ImportPlan,
    ImportProgressEmitter, ImportValue,
};
use crate::db::postgres::query::map_pg_error;
use crate::db::update::{build_insert_sql, qualified_table, quote_identifier, PlaceholderStyle};
use crate::error::AppError;
use crate::models::{ExportFormat, ImportErrorMode, ImportMode};

const COPY_BUFFER_CHUNK: usize = 64 * 1024;

/// Binds an `ImportValue` as a PostgreSQL text-format parameter for the
/// server-inferred target column type.
pub(crate) struct PgImportParam<'a>(pub(crate) &'a ImportValue);

impl fmt::Debug for PgImportParam<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PgImportParam")
            .field("value", &self.0)
            .finish()
    }
}

fn param_error(message: impl Into<String>) -> Box<dyn Error + Sync + Send> {
    Box::new(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        message.into(),
    ))
}

impl ToSql for PgImportParam<'_> {
    fn to_sql(
        &self,
        _ty: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        match self.0 {
            ImportValue::Null => Ok(IsNull::Yes),
            ImportValue::Bool(value) => {
                out.extend_from_slice(if *value { b"true" } else { b"false" });
                Ok(IsNull::No)
            }
            ImportValue::Text(text)
            | ImportValue::Integer(text)
            | ImportValue::Float(text)
            | ImportValue::Json(text) => {
                if text.as_bytes().contains(&0) {
                    return Err(param_error("Import value contains a NUL byte."));
                }
                out.extend_from_slice(text.as_bytes());
                Ok(IsNull::No)
            }
        }
    }

    fn accepts(_ty: &Type) -> bool {
        true
    }

    fn to_sql_checked(
        &self,
        ty: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn Error + Sync + Send>> {
        self.to_sql(ty, out)
    }

    fn encode_format(&self, _ty: &Type) -> Format {
        Format::Text
    }
}

pub async fn import_table(
    client: &Client,
    plan: &ImportPlan,
    cancel_requested: CancelFlag,
    progress: &mut ImportProgressEmitter,
) -> Result<ImportDriverOutcome, AppError> {
    let use_copy = matches!(plan.format, ExportFormat::Csv)
        && matches!(plan.mode, ImportMode::UseCopy)
        && matches!(plan.on_error, ImportErrorMode::Rollback);

    client
        .batch_execute("BEGIN")
        .await
        .map_err(|error| map_pg_error(&error))?;

    let result = if use_copy {
        run_copy(
            client,
            plan,
            &cancel_requested,
            progress,
        )
        .await
    } else {
        run_inserts(client, plan, &cancel_requested, progress).await
    };

    match result {
        Ok(mut outcome) => {
            if outcome.canceled || cancel_requested.load(Ordering::SeqCst) {
                let _ = client.batch_execute("ROLLBACK").await;
                outcome.canceled = true;
                outcome.rows_imported = 0;
                outcome.rows_skipped = 0;
                return Ok(outcome);
            }
            match client.batch_execute("COMMIT").await {
                Ok(()) => Ok(outcome),
                Err(error) => {
                    let _ = client.batch_execute("ROLLBACK").await;
                    Err(map_pg_error(&error))
                }
            }
        }
        Err(error) => {
            let _ = client.batch_execute("ROLLBACK").await;
            Err(error)
        }
    }
}

async fn run_inserts(
    client: &Client,
    plan: &ImportPlan,
    cancel_requested: &CancelFlag,
    progress: &mut ImportProgressEmitter,
) -> Result<ImportDriverOutcome, AppError> {
    if cancel_requested.load(Ordering::SeqCst) {
        progress.emit_final(0);
        return Ok(canceled_outcome(0, false));
    }

    let sql = build_insert_sql(
        PlaceholderStyle::Postgres,
        plan.schema.as_deref(),
        &plan.table,
        &plan.target_columns,
    );
    let statement = client
        .prepare(&sql)
        .await
        .map_err(|error| map_pg_error(&error))?;
    let skip_mode = matches!(plan.on_error, ImportErrorMode::Skip);
    let (mut receiver, reader) = spawn_row_batches(
        plan.source.clone(),
        plan.selectors.clone(),
        Arc::clone(cancel_requested),
    );

    let mut rows_processed = 0u64;
    let mut rows_imported = 0u64;
    let mut rows_skipped = 0u64;
    let mut canceled = false;
    let mut failure: Option<AppError> = None;

    'outer: loop {
        if cancel_requested.load(Ordering::SeqCst) {
            canceled = true;
            break;
        }
        let rows = match receiver.recv().await {
            None => break,
            Some(Err(error)) => {
                failure = Some(error);
                break;
            }
            Some(Ok(rows)) => rows,
        };
        for values in rows {
            if cancel_requested.load(Ordering::SeqCst) {
                canceled = true;
                break 'outer;
            }
            rows_processed += 1;

            if skip_mode {
                if let Err(error) = client
                    .batch_execute("SAVEPOINT dbloon_import_row")
                    .await
                {
                    if cancel_requested.load(Ordering::SeqCst) {
                        canceled = true;
                        break 'outer;
                    }
                    failure = Some(with_row_context(
                        map_pg_error(&error),
                        rows_processed,
                    ));
                    break 'outer;
                }
            }

            let params: Vec<PgImportParam<'_>> = values.iter().map(PgImportParam).collect();
            let refs: Vec<&(dyn ToSql + Sync)> = params
                .iter()
                .map(|param| param as &(dyn ToSql + Sync))
                .collect();

            match client.execute(&statement, &refs).await {
                Ok(_) => {
                    if skip_mode {
                        if let Err(error) = client
                            .batch_execute("RELEASE SAVEPOINT dbloon_import_row")
                            .await
                        {
                            if cancel_requested.load(Ordering::SeqCst) {
                                canceled = true;
                                break 'outer;
                            }
                            failure = Some(with_row_context(
                                map_pg_error(&error),
                                rows_processed,
                            ));
                            break 'outer;
                        }
                    }
                    rows_imported += 1;
                }
                Err(error) => {
                    if cancel_requested.load(Ordering::SeqCst) {
                        canceled = true;
                        break 'outer;
                    }
                    if skip_mode {
                        if let Err(rollback_error) = client
                            .batch_execute(
                                "ROLLBACK TO SAVEPOINT dbloon_import_row; RELEASE SAVEPOINT dbloon_import_row",
                            )
                            .await
                        {
                            failure = Some(with_row_context(
                                map_pg_error(&rollback_error),
                                rows_processed,
                            ));
                            break 'outer;
                        }
                        rows_skipped += 1;
                    } else {
                        failure =
                            Some(with_row_context(map_pg_error(&error), rows_processed));
                        break 'outer;
                    }
                }
            }
            progress.maybe_emit(rows_processed);
        }
    }

    drop(receiver);
    if let Err(error) = reader.await {
        if failure.is_none() && !canceled {
            failure = Some(AppError::internal(format!(
                "Import reader task failed: {error}"
            )));
        }
    }

    if let Some(error) = failure {
        progress.emit_final(rows_processed);
        return Err(error);
    }
    progress.emit_final(rows_processed);
    if canceled {
        return Ok(canceled_outcome(rows_processed, false));
    }
    Ok(ImportDriverOutcome {
        rows_imported,
        rows_skipped,
        rows_processed,
        canceled: false,
        used_copy: false,
    })
}

async fn run_copy(
    client: &Client,
    plan: &ImportPlan,
    cancel_requested: &CancelFlag,
    progress: &mut ImportProgressEmitter,
) -> Result<ImportDriverOutcome, AppError> {
    if cancel_requested.load(Ordering::SeqCst) {
        progress.emit_final(0);
        return Ok(canceled_outcome(0, true));
    }

    let target = qualified_table(plan.schema.as_deref(), &plan.table);
    let columns = plan
        .target_columns
        .iter()
        .map(|column| quote_identifier(column))
        .collect::<Vec<_>>()
        .join(", ");
    let copy_sql = format!("COPY {target} ({columns}) FROM STDIN WITH (FORMAT csv)");
    let statement = client
        .prepare(&copy_sql)
        .await
        .map_err(|error| map_pg_error(&error))?;
    let copy_sink = client
        .copy_in::<_, Bytes>(&statement)
        .await
        .map_err(|error| map_pg_error(&error))?;
    let mut sink = Box::pin(copy_sink);

    let (mut receiver, reader) = spawn_row_batches(
        plan.source.clone(),
        plan.selectors.clone(),
        Arc::clone(cancel_requested),
    );

    let mut buffer: Vec<u8> = Vec::with_capacity(COPY_BUFFER_CHUNK);
    let mut rows_processed = 0u64;
    let mut canceled = false;
    let mut failure: Option<AppError> = None;

    'outer: loop {
        if cancel_requested.load(Ordering::SeqCst) {
            canceled = true;
            break;
        }
        let rows = match receiver.recv().await {
            None => break,
            Some(Err(error)) => {
                failure = Some(error);
                break;
            }
            Some(Ok(rows)) => rows,
        };
        for row in rows {
            if cancel_requested.load(Ordering::SeqCst) {
                canceled = true;
                break 'outer;
            }
            encode_copy_csv_row(&row, &mut buffer);
            rows_processed += 1;
            progress.maybe_emit(rows_processed);
            if buffer.len() >= COPY_BUFFER_CHUNK {
                let chunk = std::mem::take(&mut buffer);
                if let Err(error) = sink.as_mut().send(Bytes::from(chunk)).await {
                    if cancel_requested.load(Ordering::SeqCst) {
                        canceled = true;
                        break 'outer;
                    }
                    failure = Some(map_pg_error(&error));
                    break 'outer;
                }
            }
        }
    }

    drop(receiver);
    if let Err(error) = reader.await {
        if failure.is_none() && !canceled {
            failure = Some(AppError::internal(format!(
                "Import reader task failed: {error}"
            )));
        }
    }

    let mut copied_rows = 0u64;
    if failure.is_none() && !canceled {
        if !buffer.is_empty() {
            let chunk = std::mem::take(&mut buffer);
            if let Err(error) = sink.as_mut().send(Bytes::from(chunk)).await {
                if cancel_requested.load(Ordering::SeqCst) {
                    canceled = true;
                } else {
                    failure = Some(map_pg_error(&error));
                }
            }
        }
        if failure.is_none() && !canceled {
            match sink.as_mut().finish().await {
                Ok(rows) => copied_rows = rows,
                Err(error) => {
                    if cancel_requested.load(Ordering::SeqCst) {
                        canceled = true;
                    } else {
                        failure = Some(map_pg_error(&error));
                    }
                }
            }
        }
    }

    // Drop the sink before the caller issues ROLLBACK so an aborted COPY sends
    // CopyFail/Sync and the connection returns to a ready state.
    drop(sink);

    if let Some(error) = failure {
        progress.emit_final(rows_processed);
        return Err(error);
    }
    progress.emit_final(rows_processed);
    if canceled {
        return Ok(canceled_outcome(rows_processed, true));
    }
    Ok(ImportDriverOutcome {
        rows_imported: copied_rows,
        rows_skipped: 0,
        rows_processed,
        canceled: false,
        used_copy: true,
    })
}

fn canceled_outcome(rows_processed: u64, used_copy: bool) -> ImportDriverOutcome {
    ImportDriverOutcome {
        rows_imported: 0,
        rows_skipped: 0,
        rows_processed,
        canceled: true,
        used_copy,
    }
}

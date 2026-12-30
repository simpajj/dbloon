//! PostgreSQL live session inspection and backend control.

use tokio_postgres::Client;

use crate::db::postgres::query::map_pg_error;
use crate::error::{AppError, ErrorCode};
use crate::models::PgSessionInfo;

fn map_decode_error(error: tokio_postgres::Error) -> AppError {
    AppError::new(
        ErrorCode::QueryFailed,
        format!("Could not decode pg_stat_activity row: {error}"),
    )
}

async fn supports_pg_blocking_pids(client: &Client) -> Result<bool, AppError> {
    let row = client
        .query_one(
            "SELECT EXISTS (
                 SELECT 1
                 FROM pg_catalog.pg_proc p
                 JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                 WHERE n.nspname = 'pg_catalog'
                   AND p.proname = 'pg_blocking_pids'
             )",
            &[],
        )
        .await
        .map_err(|error| map_pg_error(&error))?;
    row.try_get::<_, bool>(0).map_err(map_decode_error)
}

/// Lists live sessions from `pg_stat_activity`. The monitoring backend itself
/// is excluded so each refresh does not list its own inspection query.
pub async fn list_sessions(client: &Client) -> Result<Vec<PgSessionInfo>, AppError> {
    let has_blocking_pids = supports_pg_blocking_pids(client).await?;
    let blocking_expr = if has_blocking_pids {
        "pg_catalog.pg_blocking_pids(a.pid)"
    } else {
        "ARRAY[]::integer[]"
    };

    let sql = format!(
        "SELECT a.pid,
                a.datname::text,
                a.usename::text,
                a.application_name,
                a.client_addr::text,
                a.state,
                a.wait_event_type,
                a.wait_event,
                {blocking_expr} AS blocking_pids,
                CASE
                    WHEN COALESCE(a.query_start, a.xact_start, a.backend_start) IS NULL THEN NULL
                    ELSE (
                        GREATEST(
                            0::double precision,
                            EXTRACT(EPOCH FROM (
                                clock_timestamp()
                                - COALESCE(a.query_start, a.xact_start, a.backend_start)
                            ))::double precision * 1000.0
                        )::bigint
                    )::text
                END AS duration_ms,
                a.query
         FROM pg_catalog.pg_stat_activity a
         WHERE a.pid <> pg_backend_pid()
         ORDER BY
             (cardinality({blocking_expr}) > 0) DESC,
             (a.state = 'active') DESC,
             (a.state LIKE 'idle in transaction%') DESC,
             COALESCE(
                 EXTRACT(EPOCH FROM (
                     clock_timestamp()
                     - COALESCE(a.query_start, a.xact_start, a.backend_start)
                 ))::double precision,
                 0::double precision
             ) DESC,
             a.pid ASC"
    );

    let rows = client.query(sql.as_str(), &[]).await.map_err(|error| map_pg_error(&error))?;
    let mut sessions = Vec::with_capacity(rows.len());
    for row in rows {
        sessions.push(PgSessionInfo {
            pid: row.try_get(0).map_err(map_decode_error)?,
            database_name: row.try_get(1).map_err(map_decode_error)?,
            username: row.try_get(2).map_err(map_decode_error)?,
            application_name: row.try_get(3).map_err(map_decode_error)?,
            client_addr: row.try_get(4).map_err(map_decode_error)?,
            state: row.try_get(5).map_err(map_decode_error)?,
            wait_event_type: row.try_get(6).map_err(map_decode_error)?,
            wait_event: row.try_get(7).map_err(map_decode_error)?,
            blocking_pids: row.try_get(8).map_err(map_decode_error)?,
            duration_ms: row.try_get(9).map_err(map_decode_error)?,
            query: row.try_get(10).map_err(map_decode_error)?,
        });
    }
    Ok(sessions)
}

/// Sends SIGINT to the backend with `pid` via `pg_cancel_backend`.
pub async fn cancel_backend(client: &Client, pid: i32) -> Result<bool, AppError> {
    signal_backend(client, "SELECT pg_catalog.pg_cancel_backend($1)", pid).await
}

/// Terminates the backend with `pid` via `pg_terminate_backend`.
pub async fn terminate_backend(client: &Client, pid: i32) -> Result<bool, AppError> {
    signal_backend(client, "SELECT pg_catalog.pg_terminate_backend($1)", pid).await
}

async fn signal_backend(client: &Client, sql: &str, pid: i32) -> Result<bool, AppError> {
    let row = client
        .query_one(sql, &[&pid])
        .await
        .map_err(|error| map_pg_error(&error))?;
    row.try_get::<_, bool>(0).map_err(map_decode_error)
}

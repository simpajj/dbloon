use std::future::Future;
use std::time::Duration;

use tokio::task::AbortHandle;
use tokio_postgres::config::SslMode as PgSslMode;
use tokio_postgres::tls::NoTls;
use tokio_postgres::{CancelToken, Client, Config as PgConfig};

use crate::db::postgres::ssh::SSH_TUNNEL_LOCAL_HOST;
use crate::db::postgres::tls::PgTlsFactory;
use crate::error::{AppError, ErrorCode};
use crate::models::{ConnectionConfig, SslMode};

/// An open PostgreSQL connection and the task driving its socket.
pub struct OpenedPostgres {
    pub client: Client,
    pub cancel_token: CancelToken,
    pub tls: PgTlsFactory,
    pub connection_task: AbortHandle,
    pub server_version: String,
}

/// Connects to PostgreSQL, starts the connection driver task, and reads the
/// server version. Any failure aborts the connection task before returning.
///
/// When `ssh_tunnel_port` is supplied, the TCP connection targets the local
/// loopback SSH forward instead of the configured PostgreSQL host/port.
pub async fn open_postgres(
    config: &ConnectionConfig,
    password: Option<&str>,
    ssh_tunnel_port: Option<u16>,
) -> Result<OpenedPostgres, AppError> {
    config.validate().map_err(AppError::invalid_request)?;

    let ConnectionConfig::Postgres {
        host,
        port,
        ssl_mode,
        ssl_root_cert_path,
        ..
    } = config
    else {
        return Err(AppError::invalid_request(
            "open_postgres requires a PostgreSQL connection configuration.",
        ));
    };

    let pg_config = build_pg_config(config, password, ssh_tunnel_port)?;
    let context = match ssh_tunnel_port {
        Some(local_port) => {
            format!("PostgreSQL server at {host}:{port} via SSH tunnel on port {local_port}")
        }
        None => format!("PostgreSQL server at {host}:{port}"),
    };
    let tls_mode = *ssl_mode;
    let root_cert_path = ssl_root_cert_path.as_deref();

    let tls_factory = PgTlsFactory::from_config(tls_mode, root_cert_path)?;

    let (client, connection_task) = match &tls_factory {
        PgTlsFactory::Plain => {
            let (client, connection) = pg_config.connect(NoTls).await.map_err(|error| {
                map_pg_error(&error, &format!("Could not connect to {context}"))
            })?;
            (client, spawn_connection_task(connection))
        }
        PgTlsFactory::Rustls(tls) => {
            let (client, connection) = pg_config.connect(tls.clone()).await.map_err(|error| {
                map_pg_error(&error, &format!("Could not connect to {context}"))
            })?;
            (client, spawn_connection_task(connection))
        }
    };

    if config.read_only() {
        if let Err(error) = client
            .batch_execute("SET default_transaction_read_only = on")
            .await
        {
            connection_task.abort();
            drop(client);
            return Err(map_pg_error(
                &error,
                &format!("Connected to {context}, but could not enable read-only mode"),
            ));
        }
    }

    let server_version = match read_server_version(&client).await {
        Ok(version) => version,
        Err(error) => {
            connection_task.abort();
            drop(client);
            return Err(map_pg_error(
                &error,
                &format!("Connected to {context}, but could not read the server version"),
            ));
        }
    };
    let cancel_token = client.cancel_token();

    Ok(OpenedPostgres {
        client,
        cancel_token,
        tls: tls_factory,
        connection_task,
        server_version,
    })
}

/// Connects, reads the server version, and immediately closes the connection.
/// Used by `test_connection`; never persists or registers a session.
pub async fn probe_postgres(
    config: &ConnectionConfig,
    password: Option<&str>,
    ssh_tunnel_port: Option<u16>,
) -> Result<String, AppError> {
    let opened = open_postgres(config, password, ssh_tunnel_port).await?;
    opened.connection_task.abort();
    drop(opened.client);
    Ok(opened.server_version)
}

fn build_pg_config(
    config: &ConnectionConfig,
    password: Option<&str>,
    ssh_tunnel_port: Option<u16>,
) -> Result<PgConfig, AppError> {
    let ConnectionConfig::Postgres {
        host,
        port,
        database,
        username,
        ssl_mode,
        connect_timeout_ms,
        ..
    } = config
    else {
        return Err(AppError::invalid_request(
            "Expected a PostgreSQL connection configuration.",
        ));
    };

    let (connect_host, connect_port) = match ssh_tunnel_port {
        Some(local_port) => (SSH_TUNNEL_LOCAL_HOST, local_port),
        None => (host.as_str(), *port),
    };

    let mut pg_config = PgConfig::new();
    pg_config
        .host(connect_host)
        .port(connect_port)
        .dbname(database)
        .user(username)
        .application_name("dbloon")
        .connect_timeout(Duration::from_millis(*connect_timeout_ms));

    if let Some(password) = password {
        pg_config.password(password);
    }

    let pg_ssl_mode = match ssl_mode {
        SslMode::Disable => PgSslMode::Disable,
        SslMode::Prefer => PgSslMode::Prefer,
        SslMode::Require | SslMode::VerifyCa | SslMode::VerifyFull => PgSslMode::Require,
    };
    pg_config.ssl_mode(pg_ssl_mode);

    Ok(pg_config)
}

async fn read_server_version(client: &Client) -> Result<String, tokio_postgres::Error> {
    let row = client.query_one("SHOW server_version", &[]).await?;
    row.try_get::<_, String>(0)
}

fn spawn_connection_task<F>(connection: F) -> AbortHandle
where
    F: Future<Output = Result<(), tokio_postgres::Error>> + Send + 'static,
{
    let join_handle = tokio::spawn(async move {
        if let Err(error) = connection.await {
            eprintln!("dbloon: PostgreSQL connection closed with an error: {error}");
        }
    });
    join_handle.abort_handle()
}

fn map_pg_error(error: &tokio_postgres::Error, context: &str) -> AppError {
    if let Some(db_error) = error.as_db_error() {
        let mut app_error = AppError::new(
            ErrorCode::ConnectionFailed,
            format!("{context}: {}", db_error.message()),
        );
        app_error.sql_state = Some(db_error.code().code().to_owned());
        app_error.detail = db_error.detail().map(ToOwned::to_owned);
        app_error.hint = db_error.hint().map(ToOwned::to_owned);
        app_error
    } else {
        AppError::connection_failed(format!("{context}: {error}"))
    }
}

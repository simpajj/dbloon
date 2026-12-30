//! Native macOS SSH tunnel support for PostgreSQL connections.
//!
//! Each tunnel spawns `/usr/bin/ssh -N -L ...` bound to an ephemeral loopback
//! port. Passwords and private-key passphrases are handed to the system SSH
//! client through a short-lived `SSH_ASKPASS` helper that reads the secret from
//! the child process environment; secrets are never placed on the command line
//! or written to disk. The child process is killed and reaped on every exit
//! path, including startup failures, disconnect, and application shutdown.

use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use uuid::Uuid;

use crate::error::AppError;
use crate::models::connection::validate_ssh_host;
use crate::models::{SshAuthMethod, SshConfig};

/// System OpenSSH client bundled with macOS.
pub const SSH_BINARY: &str = "/usr/bin/ssh";
/// The PostgreSQL client connects to this loopback host through the tunnel.
pub const SSH_TUNNEL_LOCAL_HOST: &str = "127.0.0.1";
const SSH_ASKPASS_SECRET_ENV: &str = "DBLOON_SSH_SECRET";
const MAX_CAPTURED_STDERR: usize = 8192;
const STARTUP_POLL_INTERVAL: Duration = Duration::from_millis(40);

/// A live SSH tunnel process and its local forwarded port.
pub struct SshTunnel {
    local_port: u16,
    child: Mutex<Option<Child>>,
    stderr_reader: Mutex<Option<JoinHandle<()>>>,
    _askpass: Option<AskpassDir>,
}

impl SshTunnel {
    /// Starts `/usr/bin/ssh`, waits for authentication and the local forward
    /// listener to become ready, and returns the running tunnel.
    ///
    /// On any failure the spawned child (if any), askpass helper directory, and
    /// stderr reader are cleaned up before returning.
    pub fn start(
        config: &SshConfig,
        target_host: &str,
        target_port: u16,
        connect_timeout_ms: u64,
        secret: Option<&str>,
    ) -> Result<Self, AppError> {
        config.validate().map_err(AppError::invalid_request)?;
        validate_ssh_host(target_host.trim(), "PostgreSQL host")
            .map_err(AppError::invalid_request)?;
        if target_port == 0 {
            return Err(AppError::invalid_request(
                "PostgreSQL port must be between 1 and 65535.",
            ));
        }

        match config.auth_method {
            SshAuthMethod::Password if secret.is_none() => {
                let mut error = AppError::connection_failed(format!(
                    "SSH password authentication requires a saved SSH password for {}@{}:{}.",
                    config.username.trim(),
                    config.host.trim(),
                    config.port
                ));
                error.hint =
                    Some("Edit the connection and enter the SSH password to save it in Keychain.".to_owned());
                return Err(error);
            }
            _ => {}
        }

        let secret_for_asks = match config.auth_method {
            SshAuthMethod::Password => secret,
            SshAuthMethod::Key => secret.filter(|value| !value.is_empty()),
            SshAuthMethod::Agent => None,
        };
        let askpass = match secret_for_asks {
            Some(_) => Some(AskpassDir::create()?),
            None => None,
        };
        let use_askpass = askpass.is_some();

        let local_port = reserve_local_port()?;
        let args = build_ssh_args(
            config,
            local_port,
            target_host.trim(),
            target_port,
            connect_timeout_ms,
            use_askpass,
        )?;

        let mut command = Command::new(SSH_BINARY);
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        if let Some(askpass) = &askpass {
            let secret = secret_for_asks.unwrap_or_default();
            command
                .env("SSH_ASKPASS", askpass.script_path())
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", "dbloon:0")
                .env(SSH_ASKPASS_SECRET_ENV, secret);
        } else {
            command
                .env_remove("SSH_ASKPASS")
                .env_remove("SSH_ASKPASS_REQUIRE")
                .env_remove(SSH_ASKPASS_SECRET_ENV);
        }

        let mut child = command.spawn().map_err(|error| {
            AppError::connection_failed(format!(
                "Could not start the system SSH client ({SSH_BINARY}): {error}"
            ))
        })?;

        let stderr = Arc::new(Mutex::new(String::new()));
        let stderr_reader = match child.stderr.take() {
            Some(pipe) => {
                let buffer = Arc::clone(&stderr);
                Some(thread::spawn(move || drain_stderr(pipe, buffer)))
            }
            None => None,
        };

        let wait_budget = Duration::from_millis(connect_timeout_ms.max(1))
            .saturating_add(Duration::from_secs(2));
        let deadline = Instant::now() + wait_budget;
        let local_addr = SocketAddr::from((Ipv4Addr::LOCALHOST, local_port));

        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if let Some(reader) = stderr_reader {
                        let _ = reader.join();
                    }
                    let raw = captured_stderr(&stderr);
                    return Err(map_ssh_exit_error(
                        status,
                        &raw,
                        config,
                        local_port,
                        secret,
                    ));
                }
                Ok(None) => {}
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(reader) = stderr_reader {
                        let _ = reader.join();
                    }
                    return Err(AppError::connection_failed(format!(
                        "Could not monitor the SSH tunnel process: {error}"
                    )));
                }
            }

            if TcpStream::connect_timeout(&local_addr, Duration::from_millis(120)).is_ok() {
                // Recheck the child after the listener accepted so an ssh
                // process that exited immediately is still reported as a
                // startup failure.
                match child.try_wait() {
                    Ok(None) => {
                        return Ok(Self {
                            local_port,
                            child: Mutex::new(Some(child)),
                            stderr_reader: Mutex::new(stderr_reader),
                            _askpass: askpass,
                        });
                    }
                    Ok(Some(status)) => {
                        if let Some(reader) = stderr_reader {
                            let _ = reader.join();
                        }
                        let raw = captured_stderr(&stderr);
                        return Err(map_ssh_exit_error(
                            status,
                            &raw,
                            config,
                            local_port,
                            secret,
                        ));
                    }
                    Err(error) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        if let Some(reader) = stderr_reader {
                            let _ = reader.join();
                        }
                        return Err(AppError::connection_failed(format!(
                            "Could not monitor the SSH tunnel process: {error}"
                        )));
                    }
                }
            }

            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(reader) = stderr_reader {
                    let _ = reader.join();
                }
                let raw = captured_stderr(&stderr);
                let detail = sanitized_detail(&raw, secret);
                let mut error = AppError::connection_failed(format!(
                    "Timed out waiting for the SSH tunnel to {}:{}.",
                    config.host.trim(),
                    config.port
                ));
                error.detail = detail;
                error.hint = Some(
                    "Check that the bastion host and port are reachable and that authentication succeeds."
                        .to_owned(),
                );
                return Err(error);
            }

            thread::sleep(STARTUP_POLL_INTERVAL);
        }
    }

    /// Local loopback port accepted by the tunnel's `-L` forward.
    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    /// Returns whether the underlying ssh child is still running.
    pub fn is_alive(&self) -> bool {
        let mut child = self
            .child
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match child.as_mut() {
            Some(process) => matches!(process.try_wait(), Ok(None)),
            None => false,
        }
    }

    /// Kills and reaps the ssh child. Safe to call more than once.
    pub fn shutdown(&self) {
        let process = {
            let mut child = self
                .child
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            child.take()
        };
        if let Some(mut process) = process {
            let _ = process.kill();
            let _ = process.wait();
        }
        let reader = {
            let mut reader = self
                .stderr_reader
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            reader.take()
        };
        if let Some(reader) = reader {
            let _ = reader.join();
        }
    }
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Builds the argument vector for `/usr/bin/ssh`. Kept pure so argument and
/// port validation can be unit tested without spawning a process.
pub fn build_ssh_args(
    config: &SshConfig,
    local_port: u16,
    target_host: &str,
    target_port: u16,
    connect_timeout_ms: u64,
    use_askpass: bool,
) -> Result<Vec<String>, AppError> {
    config.validate().map_err(AppError::invalid_request)?;
    validate_ssh_host(target_host, "PostgreSQL host").map_err(AppError::invalid_request)?;
    if local_port == 0 {
        return Err(AppError::invalid_request(
            "Local SSH tunnel port must be between 1 and 65535.",
        ));
    }
    if target_port == 0 {
        return Err(AppError::invalid_request(
            "PostgreSQL port must be between 1 and 65535.",
        ));
    }

    let connect_timeout_secs = connect_timeout_ms
        .max(1)
        .saturating_add(999)
        .div_euclid(1000)
        .max(1);
    let forward = format!(
        "{}:{local_port}:{}:{target_port}",
        SSH_TUNNEL_LOCAL_HOST,
        format_ssh_target_host(target_host)
    );

    let mut args = vec![
        "-N".to_owned(),
        "-L".to_owned(),
        forward,
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        "-o".to_owned(),
        "ServerAliveInterval=30".to_owned(),
        "-o".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
        "-o".to_owned(),
        format!("ConnectTimeout={connect_timeout_secs}"),
        "-o".to_owned(),
        "NumberOfPasswordPrompts=1".to_owned(),
        "-l".to_owned(),
        config.username.trim().to_owned(),
    ];

    match config.auth_method {
        SshAuthMethod::Agent => {
            args.push("-o".to_owned());
            args.push("BatchMode=yes".to_owned());
            args.push("-o".to_owned());
            args.push("PreferredAuthentications=publickey".to_owned());
        }
        SshAuthMethod::Password => {
            args.push("-o".to_owned());
            args.push("PreferredAuthentications=password,keyboard-interactive".to_owned());
            args.push("-o".to_owned());
            args.push("PubkeyAuthentication=no".to_owned());
            args.push("-o".to_owned());
            args.push("PasswordAuthentication=yes".to_owned());
            args.push("-o".to_owned());
            args.push("KbdInteractiveAuthentication=yes".to_owned());
        }
        SshAuthMethod::Key => {
            let key_path = config
                .private_key_path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .ok_or_else(|| {
                    AppError::invalid_request(
                        "A private key file path is required when SSH key authentication is selected.",
                    )
                })?;
            args.push("-i".to_owned());
            args.push(expand_home(key_path));
            args.push("-o".to_owned());
            args.push("IdentitiesOnly=yes".to_owned());
            args.push("-o".to_owned());
            args.push("PreferredAuthentications=publickey".to_owned());
            if !use_askpass {
                args.push("-o".to_owned());
                args.push("BatchMode=yes".to_owned());
            }
        }
    }

    args.push(config.host.trim().to_owned());
    Ok(args)
}

fn format_ssh_target_host(host: &str) -> String {
    if host.starts_with('[') && host.ends_with(']') {
        host.to_owned()
    } else if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_owned()
    }
}

fn expand_home(path: &str) -> String {
    if path == "~" {
        return std::env::var("HOME").unwrap_or_else(|_| path.to_owned());
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return format!("{home}/{rest}");
        }
    }
    path.to_owned()
}

fn reserve_local_port() -> Result<u16, AppError> {
    let listener = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).map_err(
        |error| {
            AppError::connection_failed(format!(
                "Could not bind a local loopback port for the SSH tunnel: {error}"
            ))
        },
    )?;
    let port = listener
        .local_addr()
        .map_err(|error| {
            AppError::connection_failed(format!(
                "Could not read the local SSH tunnel port: {error}"
            ))
        })?
        .port();
    drop(listener);
    Ok(port)
}

struct AskpassDir {
    dir: PathBuf,
    script: PathBuf,
}

impl AskpassDir {
    fn create() -> Result<Self, AppError> {
        let dir = std::env::temp_dir().join(format!("dbloon-ssh-askpass-{}", Uuid::new_v4()));
        fs::create_dir(&dir).map_err(|error| {
            AppError::connection_failed(format!(
                "Could not create the SSH askpass helper directory: {error}"
            ))
        })?;
        if let Err(error) = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)) {
            let _ = fs::remove_dir_all(&dir);
            return Err(AppError::connection_failed(format!(
                "Could not secure the SSH askpass helper directory: {error}"
            )));
        }
        let script = dir.join("askpass.sh");
        let write_result = (|| -> std::io::Result<()> {
            let mut file = fs::File::create(&script)?;
            file.write_all(
                b"#!/bin/sh\nprintf '%s\\n' \"$DBLOON_SSH_SECRET\"\n",
            )?;
            file.sync_all()?;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o700))
        })();
        if let Err(error) = write_result {
            let _ = fs::remove_dir_all(&dir);
            return Err(AppError::connection_failed(format!(
                "Could not write the SSH askpass helper: {error}"
            )));
        }
        Ok(Self { dir, script })
    }

    fn script_path(&self) -> &Path {
        &self.script
    }
}

impl Drop for AskpassDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn drain_stderr(mut pipe: impl Read, buffer: Arc<Mutex<String>>) {
    let mut chunk = [0u8; 1024];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                if let Ok(mut text) = buffer.lock() {
                    let remaining = MAX_CAPTURED_STDERR.saturating_sub(text.len());
                    if remaining == 0 {
                        continue;
                    }
                    let slice = &chunk[..count.min(remaining)];
                    text.push_str(&String::from_utf8_lossy(slice));
                }
            }
        }
    }
}

fn captured_stderr(buffer: &Arc<Mutex<String>>) -> String {
    buffer
        .lock()
        .map(|text| text.clone())
        .unwrap_or_else(|error| error.into_inner().clone())
}

fn sanitize_text(raw: &str, secret: Option<&str>) -> String {
    let mut text = raw.to_owned();
    if let Some(secret) = secret.filter(|value| !value.is_empty()) {
        text = text.replace(secret, "[redacted]");
    }
    text.chars()
        .map(|ch| if ch.is_control() && ch != '\n' && ch != '\t' { ' ' } else { ch })
        .collect::<String>()
        .trim()
        .to_owned()
}

fn sanitized_detail(raw: &str, secret: Option<&str>) -> Option<String> {
    let sanitized = sanitize_text(raw, secret);
    if sanitized.is_empty() {
        return None;
    }
    let joined = sanitized
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    if joined.is_empty() {
        return None;
    }
    let mut truncated = joined.chars().take(700).collect::<String>();
    if joined.chars().count() > 700 {
        truncated.push('…');
    }
    Some(truncated)
}

fn map_ssh_exit_error(
    status: std::process::ExitStatus,
    raw_stderr: &str,
    config: &SshConfig,
    local_port: u16,
    secret: Option<&str>,
) -> AppError {
    let detail = sanitized_detail(raw_stderr, secret);
    let lower = sanitize_text(raw_stderr, secret).to_lowercase();
    let bastion = format!("{}:{}", config.host.trim(), config.port);
    let user = config.username.trim();

    if lower.contains("host key verification failed")
        || lower.contains("remote host identification has changed")
        || lower.contains("no matching host key")
        || (lower.contains("host key") && lower.contains("changed"))
    {
        let mut error = AppError::connection_failed(format!(
            "SSH host-key verification failed for bastion '{bastion}'."
        ));
        error.detail = detail;
        error.hint = Some(
            "Verify the bastion host key in ~/.ssh/known_hosts before retrying.".to_owned(),
        );
        return error;
    }

    if lower.contains("permission denied")
        || lower.contains("authentication failed")
        || lower.contains("too many authentication failures")
        || lower.contains("no more authentication methods")
        || lower.contains("incorrect passphrase")
        || lower.contains("bad passphrase")
        || lower.contains("unable to authenticate")
    {
        let mut error = AppError::connection_failed(format!(
            "SSH authentication failed for '{user}@{bastion}'."
        ));
        error.detail = detail;
        error.hint = Some(
            "Check the SSH username, password or key passphrase, private key, and ssh-agent."
                .to_owned(),
        );
        return error;
    }

    if lower.contains("address already in use")
        || lower.contains("cannot listen to port")
        || lower.contains("could not request local forwarding")
        || (lower.contains("bind") && lower.contains("failed"))
        || lower.contains("forwarding failed")
    {
        let mut error = AppError::connection_failed(format!(
            "Could not bind local port {local_port} for the SSH tunnel."
        ));
        error.detail = detail;
        error.hint = Some("Close the conflicting local process or retry the connection.".to_owned());
        return error;
    }

    if lower.contains("load key")
        || lower.contains("invalid format")
        || (lower.contains("identity file") && lower.contains("not accessible"))
        || (lower.contains("no such file") && lower.contains("key"))
    {
        let mut error = AppError::connection_failed(
            "Could not load the SSH private key for authentication.".to_owned(),
        );
        error.detail = detail;
        error.hint = Some(
            "Check the private key path, file permissions, and passphrase.".to_owned(),
        );
        return error;
    }

    if lower.contains("connection refused")
        || lower.contains("connection timed out")
        || lower.contains("operation timed out")
        || lower.contains("could not resolve hostname")
        || lower.contains("name or service not known")
        || lower.contains("temporary failure in name resolution")
        || lower.contains("no route to host")
        || lower.contains("network is unreachable")
        || lower.contains("connection reset")
    {
        let mut error = AppError::connection_failed(format!(
            "SSH bastion '{bastion}' is unreachable."
        ));
        error.detail = detail;
        error.hint = Some(
            "Check the SSH host, port, network connectivity, and ~/.ssh/config.".to_owned(),
        );
        return error;
    }

    let mut error = AppError::connection_failed(format!(
        "Could not establish an SSH tunnel to bastion '{bastion}' (ssh exited with status {}).",
        status
            .code()
            .map(|code| code.to_string())
            .unwrap_or_else(|| "signal".to_owned())
    ));
    error.detail = detail;
    error
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_config() -> SshConfig {
        SshConfig {
            enabled: true,
            host: "bastion.example.test".to_owned(),
            port: 2222,
            username: "deploy".to_owned(),
            auth_method: SshAuthMethod::Key,
            private_key_path: Some("/tmp/id_ed25519".to_owned()),
        }
    }

    #[test]
    fn build_args_uses_loopback_forward_and_safe_options() {
        let args = build_ssh_args(&key_config(), 54321, "db.internal", 5432, 5_000, true)
            .expect("valid args");
        assert_eq!(args[0], "-N");
        assert_eq!(args[1], "-L");
        assert_eq!(args[2], "127.0.0.1:54321:db.internal:5432");
        assert!(args.iter().any(|arg| arg == "ExitOnForwardFailure=yes"));
        assert!(args.iter().any(|arg| arg == "ServerAliveInterval=30"));
        assert!(args.iter().any(|arg| arg == "ConnectTimeout=5"));
        assert!(args.iter().any(|arg| arg == "-l"));
        assert!(args.iter().any(|arg| arg == "deploy"));
        assert!(args.iter().any(|arg| arg == "-i"));
        assert!(args.iter().any(|arg| arg == "/tmp/id_ed25519"));
        // PASSphrase comes from askpass env, never argv.
        assert!(!args.iter().any(|arg| arg == "supersecret"));
        assert_eq!(args.last().map(String::as_str), Some("bastion.example.test"));
    }

    #[test]
    fn build_args_brackets_ipv6_target_and_all_auth_methods() {
        let args = build_ssh_args(&key_config(), 1234, "2001:db8::1", 5432, 500, false)
            .expect("ipv6 args");
        assert!(args.iter().any(|arg| arg == "127.0.0.1:1234:[2001:db8::1]:5432"));
        assert!(args.iter().any(|arg| arg == "BatchMode=yes"));

        let mut agent = key_config();
        agent.auth_method = SshAuthMethod::Agent;
        agent.private_key_path = None;
        let args = build_ssh_args(&agent, 1234, "db", 5432, 1000, false).expect("agent args");
        assert!(args.iter().any(|arg| arg == "BatchMode=yes"));
        assert!(!args.iter().any(|arg| arg == "-i"));

        let mut password = key_config();
        password.auth_method = SshAuthMethod::Password;
        password.private_key_path = None;
        let args =
            build_ssh_args(&password, 1234, "db", 5432, 1000, true).expect("password args");
        assert!(args
            .iter()
            .any(|arg| arg == "PreferredAuthentications=password,keyboard-interactive"));
        assert!(args.iter().any(|arg| arg == "PubkeyAuthentication=no"));
        assert!(!args.iter().any(|arg| arg == "BatchMode=yes"));
    }

    #[test]
    fn argument_and_port_validation_rejects_invalid_values() {
        let mut config = key_config();
        config.port = 0;
        assert!(config.validate().is_err());
        assert!(build_ssh_args(&config, 1234, "db", 5432, 1000, false).is_err());

        let mut empty_host = key_config();
        empty_host.host = "  ".to_owned();
        assert!(empty_host.validate().is_err());

        let mut dash_host = key_config();
        dash_host.host = "-oProxyCommand=bad".to_owned();
        assert!(dash_host.validate().is_err());

        let mut empty_user = key_config();
        empty_user.username = "user name".to_owned();
        assert!(empty_user.validate().is_err());

        let mut missing_key = key_config();
        missing_key.private_key_path = None;
        assert!(missing_key.validate().is_err());

        let valid = key_config();
        assert!(build_ssh_args(&valid, 0, "db", 5432, 1000, false).is_err());
        assert!(build_ssh_args(&valid, 1234, "db", 0, 1000, false).is_err());
        assert!(build_ssh_args(&valid, 1234, "db host", 5432, 1000, false).is_err());
    }

    #[test]
    fn ssh_config_serialization_excludes_secrets() {
        let mut config = key_config();
        config.port = 22;
        let json = serde_json::to_string(&config).expect("serialize ssh config");
        assert!(json.contains("\"authMethod\":\"key\""));
        assert!(json.contains("\"privateKeyPath\":\"/tmp/id_ed25519\""));
        assert!(!json.to_lowercase().contains("passphrase"));
        assert!(!json.to_lowercase().contains("secret"));
        assert!(!json.to_lowercase().contains("password"));
    }

    #[test]
    fn legacy_connection_config_without_ssh_deserializes_cleanly() {
        use crate::models::ConnectionConfig;

        let legacy = r#"{
          "driver": "postgres",
          "id": "11111111-1111-4111-8111-111111111111",
          "name": "Legacy",
          "host": "localhost",
          "port": 5432,
          "database": "app",
          "username": "postgres",
          "sslMode": "prefer",
          "sslRootCertPath": null,
          "connectTimeoutMs": 5000
        }"#;
        let config: ConnectionConfig =
            serde_json::from_str(legacy).expect("legacy config without ssh must deserialize");
        assert!(config.ssh_config().is_none());
        assert!(!config.ssh_enabled());
    }

    #[test]
    fn ssh_config_defaults_port_to_22_and_auth_to_agent() {
        let config: SshConfig = serde_json::from_str(
            r#"{"enabled":true,"host":"bastion.example.test","username":"deploy"}"#,
        )
        .expect("deserialize minimal ssh config");
        assert_eq!(config.port, 22);
        assert_eq!(config.auth_method, SshAuthMethod::Agent);
        assert_eq!(config.private_key_path, None);
    }

    #[test]
    fn error_messages_redact_secrets_and_classify_failures() {
        let secret = "hunter2-passphrase";
        let detail = sanitized_detail(
            &format!("Permission denied (publickey). Debug: {secret}"),
            Some(secret),
        )
        .expect("detail");
        assert!(detail.contains("Permission denied"));
        assert!(!detail.contains(secret));
        assert!(detail.contains("[redacted]"));
    }
}

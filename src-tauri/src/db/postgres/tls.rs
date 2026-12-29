//! Pluggable PostgreSQL TLS configuration backed by `tokio-postgres-rustls`.
//!
//! Mode mapping follows the architecture contract:
//! - `disable`: plaintext
//! - `prefer`: opportunistic TLS without certificate validation, falls back to plaintext
//! - `require`: TLS encryption without certificate/hostname verification
//! - `verifyCa`: certificate chain verified, hostname not checked
//! - `verifyFull`: certificate chain and hostname verified

use std::fs::File;
use std::io::BufReader;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as RustlsError, RootCertStore, SignatureScheme,
};
use tokio_postgres::tls::NoTls;
use tokio_postgres::CancelToken;
use tokio_postgres_rustls::MakeRustlsConnect;

use crate::error::AppError;
use crate::models::SslMode;

/// Retained TLS configuration for a PostgreSQL session.
///
/// The same connector is used for connecting and for out-of-band cancellation
/// requests (`CancelToken::cancel_query`).
#[derive(Clone)]
pub enum PgTlsFactory {
    Plain,
    Rustls(MakeRustlsConnect),
}

impl PgTlsFactory {
    pub fn from_config(
        ssl_mode: SslMode,
        ssl_root_cert_path: Option<&str>,
    ) -> Result<Self, AppError> {
        Ok(match build_tls_connector(ssl_mode, ssl_root_cert_path)? {
            None => Self::Plain,
            Some(connector) => Self::Rustls(connector),
        })
    }

    pub async fn cancel_query(&self, token: &CancelToken) -> Result<(), tokio_postgres::Error> {
        match self {
            Self::Plain => token.cancel_query(NoTls).await,
            Self::Rustls(tls) => token.cancel_query(tls.clone()).await,
        }
    }
}

/// Builds the TLS connector for a PostgreSQL session.
///
/// Returns `Ok(None)` for `SslMode::Disable`.
pub fn build_tls_connector(
    ssl_mode: SslMode,
    ssl_root_cert_path: Option<&str>,
) -> Result<Option<MakeRustlsConnect>, AppError> {
    if matches!(ssl_mode, SslMode::Disable) {
        return Ok(None);
    }

    #[allow(deprecated)]
    // rustls 0.23.49 deprecates ring in favor of aws-lc-rs; ring is our chosen provider for portability.
    let provider = rustls::crypto::ring::default_provider();
    let supported = provider.signature_verification_algorithms;

    let builder = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .map_err(|error| {
            AppError::connection_failed(format!("Could not initialize TLS configuration: {error}"))
        })?;

    let client_config = match ssl_mode {
        SslMode::Disable => return Ok(None),
        SslMode::Prefer | SslMode::Require => builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoCertificateVerification { supported }))
            .with_no_client_auth(),
        SslMode::VerifyCa => {
            let roots = load_root_store(ssl_root_cert_path)?;
            let verifier = CaOnlyVerification {
                roots: roots.roots,
                supported,
            };
            builder
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(verifier))
                .with_no_client_auth()
        }
        SslMode::VerifyFull => {
            let roots = load_root_store(ssl_root_cert_path)?;
            builder.with_root_certificates(roots).with_no_client_auth()
        }
    };

    Ok(Some(MakeRustlsConnect::new(client_config)))
}

fn load_root_store(ssl_root_cert_path: Option<&str>) -> Result<RootCertStore, AppError> {
    let mut roots = RootCertStore::empty();

    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        // Ignore individual malformed/unusable system certificates; if none are
        // usable the explicit emptiness check below reports the problem.
        let _ = roots.add(cert);
    }

    if let Some(path) = ssl_root_cert_path {
        if !path.trim().is_empty() {
            let file = File::open(path).map_err(|error| {
                AppError::connection_failed(format!(
                    "Could not open SSL root certificate file '{path}': {error}"
                ))
            })?;
            let mut reader = BufReader::new(file);
            let mut added = 0usize;
            for cert in rustls_pemfile::certs(&mut reader) {
                let cert = cert.map_err(|error| {
                    AppError::connection_failed(format!(
                        "Could not parse SSL root certificate file '{path}': {error}"
                    ))
                })?;
                roots.add(cert).map_err(|error| {
                    AppError::connection_failed(format!(
                        "Invalid certificate in SSL root certificate file '{path}': {error}"
                    ))
                })?;
                added += 1;
            }
            if added == 0 {
                return Err(AppError::connection_failed(format!(
                    "SSL root certificate file '{path}' does not contain any certificates."
                )));
            }
        }
    }

    if roots.is_empty() {
        return Err(AppError::connection_failed(
            "No trusted TLS root certificates are available. Provide a root certificate file or use sslMode=require.",
        ));
    }

    Ok(roots)
}

/// Certificate verifier used for `prefer`/`require`: encrypts the connection
/// but deliberately skips certificate and hostname verification.
#[derive(Debug)]
struct NoCertificateVerification {
    supported: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for NoCertificateVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(message, cert, dss, &self.supported)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(message, cert, dss, &self.supported)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.supported.supported_schemes()
    }
}

/// Certificate verifier used for `verifyCa`: verifies the chain and validity
/// period against the configured roots, but does not check the hostname.
#[derive(Debug)]
struct CaOnlyVerification {
    roots: Vec<rustls::pki_types::TrustAnchor<'static>>,
    supported: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for CaOnlyVerification {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let cert = webpki::EndEntityCert::try_from(end_entity).map_err(|error| {
            RustlsError::General(format!("invalid server certificate: {error}"))
        })?;

        cert.verify_for_usage(
            self.supported.all,
            &self.roots,
            intermediates,
            now,
            webpki::KeyUsage::server_auth(),
            None,
            None,
        )
        .map_err(|error| {
            RustlsError::General(format!("server certificate validation failed: {error}"))
        })?;

        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(message, cert, dss, &self.supported)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(message, cert, dss, &self.supported)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.supported.supported_schemes()
    }
}

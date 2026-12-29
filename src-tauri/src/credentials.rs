//! Credential storage abstraction.
//!
//! Production builds store PostgreSQL passwords in the macOS Keychain via the
//! `keyring` crate, keyed by the connection UUID. Tests use an in-memory store
//! so they never touch the real Keychain.

#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::{Arc, Mutex};

use crate::error::AppError;

/// Keychain service name shown to the user in Keychain Access.
pub const KEYCHAIN_SERVICE: &str = "com.dbloon.app";

/// Secret storage keyed by connection UUID.
pub trait CredentialStore: Send + Sync {
    fn set_password(&self, connection_id: &str, password: &str) -> Result<(), AppError>;
    /// Returns `Ok(None)` when no password is stored for the connection.
    fn get_password(&self, connection_id: &str) -> Result<Option<String>, AppError>;
    fn delete_password(&self, connection_id: &str) -> Result<(), AppError>;
}

/// macOS Keychain-backed credential store (`keyring` crate).
#[derive(Debug, Clone)]
pub struct KeyringCredentialStore {
    service: String,
}

impl KeyringCredentialStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, connection_id: &str) -> Result<keyring::Entry, AppError> {
        keyring::Entry::new(&self.service, connection_id).map_err(|error| {
            AppError::credential_failed(format!(
                "Could not access the macOS Keychain for this connection: {error}"
            ))
        })
    }
}

impl Default for KeyringCredentialStore {
    fn default() -> Self {
        Self::new(KEYCHAIN_SERVICE)
    }
}

impl CredentialStore for KeyringCredentialStore {
    fn set_password(&self, connection_id: &str, password: &str) -> Result<(), AppError> {
        let entry = self.entry(connection_id)?;
        entry.set_password(password).map_err(|error| {
            AppError::credential_failed(format!(
                "Could not save the password in the macOS Keychain: {error}"
            ))
        })
    }

    fn get_password(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        let entry = self.entry(connection_id)?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(AppError::credential_failed(format!(
                "Could not read the saved password from the macOS Keychain: {error}"
            ))),
        }
    }

    fn delete_password(&self, connection_id: &str) -> Result<(), AppError> {
        let entry = self.entry(connection_id)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(AppError::credential_failed(format!(
                "Could not delete the saved password from the macOS Keychain: {error}"
            ))),
        }
    }
}

/// In-memory credential store used by unit tests.
#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub struct MemoryCredentialStore {
    passwords: Arc<Mutex<HashMap<String, String>>>,
}

#[cfg(test)]
impl MemoryCredentialStore {
    pub fn stored(&self, connection_id: &str) -> Option<String> {
        self.passwords
            .lock()
            .ok()
            .and_then(|map| map.get(connection_id).cloned())
    }
}

#[cfg(test)]
impl CredentialStore for MemoryCredentialStore {
    fn set_password(&self, connection_id: &str, password: &str) -> Result<(), AppError> {
        let mut passwords = self
            .passwords
            .lock()
            .map_err(|_| AppError::internal("Credential store lock was poisoned."))?;
        passwords.insert(connection_id.to_owned(), password.to_owned());
        Ok(())
    }

    fn get_password(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        let passwords = self
            .passwords
            .lock()
            .map_err(|_| AppError::internal("Credential store lock was poisoned."))?;
        Ok(passwords.get(connection_id).cloned())
    }

    fn delete_password(&self, connection_id: &str) -> Result<(), AppError> {
        let mut passwords = self
            .passwords
            .lock()
            .map_err(|_| AppError::internal("Credential store lock was poisoned."))?;
        passwords.remove(connection_id);
        Ok(())
    }
}

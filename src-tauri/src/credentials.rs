//! Credential storage abstraction.
//!
//! Production builds store PostgreSQL passwords in the macOS Keychain via the
//! `keyring` crate, keyed by the connection UUID. A per-process cache avoids
//! re-reading the same Keychain item on every connect/test/reconnect (macOS
//! will otherwise prompt for access when the requesting binary's code
//! signature does not match the item's ACL, which is common for ad-hoc signed
//! development builds). Tests use an in-memory store so they never touch the
//! real Keychain.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use crate::error::AppError;

/// Keychain service name shown to the user in Keychain Access.
pub const KEYCHAIN_SERVICE: &str = "com.dbloon.app";

/// Keychain account key for the SSH password/passphrase of a connection.
pub fn ssh_credential_key(connection_id: &str) -> String {
    format!("ssh:{connection_id}")
}

/// Secret storage keyed by connection UUID.
pub trait CredentialStore: Send + Sync {
    fn set_password(&self, connection_id: &str, password: &str) -> Result<(), AppError>;
    /// Returns `Ok(None)` when no password is stored for the connection.
    fn get_password(&self, connection_id: &str) -> Result<Option<String>, AppError>;
    fn delete_password(&self, connection_id: &str) -> Result<(), AppError>;
    /// Stores an SSH password or private-key passphrase under `ssh:<id>`.
    fn set_ssh_secret(&self, connection_id: &str, secret: &str) -> Result<(), AppError>;
    /// Returns `Ok(None)` when no SSH secret is stored for the connection.
    fn get_ssh_secret(&self, connection_id: &str) -> Result<Option<String>, AppError>;
    fn delete_ssh_secret(&self, connection_id: &str) -> Result<(), AppError>;
}

trait KeyringBackend: Send + Sync {
    fn set_password(
        &self,
        service: &str,
        account: &str,
        password: &str,
    ) -> Result<(), keyring::Error>;
    fn get_password(&self, service: &str, account: &str) -> Result<String, keyring::Error>;
    fn delete_password(&self, service: &str, account: &str) -> Result<(), keyring::Error>;
}

#[derive(Debug, Clone, Copy)]
struct SystemKeyringBackend;

impl KeyringBackend for SystemKeyringBackend {
    fn set_password(
        &self,
        service: &str,
        account: &str,
        password: &str,
    ) -> Result<(), keyring::Error> {
        let entry = keyring::Entry::new(service, account)?;
        entry.set_password(password)
    }

    fn get_password(&self, service: &str, account: &str) -> Result<String, keyring::Error> {
        let entry = keyring::Entry::new(service, account)?;
        entry.get_password()
    }

    fn delete_password(&self, service: &str, account: &str) -> Result<(), keyring::Error> {
        let entry = keyring::Entry::new(service, account)?;
        entry.delete_credential()
    }
}

#[derive(Debug, Clone)]
struct CachedCredentialStore<B: KeyringBackend> {
    service: String,
    backend: B,
    cache: Arc<Mutex<HashMap<String, String>>>,
}

impl<B: KeyringBackend> CachedCredentialStore<B> {
    fn new(service: impl Into<String>, backend: B) -> Self {
        Self {
            service: service.into(),
            backend,
            cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn lock_cache(&self) -> Result<MutexGuard<'_, HashMap<String, String>>, AppError> {
        self.cache
            .lock()
            .map_err(|_| AppError::internal("The credential cache lock was poisoned."))
    }

    fn cached_secret(&self, account: &str) -> Result<Option<String>, AppError> {
        Ok(self.lock_cache()?.get(account).cloned())
    }

    fn cache_secret(&self, account: &str, secret: &str) -> Result<(), AppError> {
        self.lock_cache()?.insert(account.to_owned(), secret.to_owned());
        Ok(())
    }

    fn remove_cached_secret(&self, account: &str) -> Result<(), AppError> {
        self.lock_cache()?.remove(account);
        Ok(())
    }

    fn set_secret(&self, account: &str, secret: &str, label: &str) -> Result<(), AppError> {
        self.backend
            .set_password(&self.service, account, secret)
            .map_err(|error| {
                AppError::credential_failed(format!(
                    "Could not save the {label} in the macOS Keychain: {error}"
                ))
            })?;
        self.cache_secret(account, secret)
    }

    fn get_secret(&self, account: &str, label: &str) -> Result<Option<String>, AppError> {
        if let Some(secret) = self.cached_secret(account)? {
            return Ok(Some(secret));
        }
        match self.backend.get_password(&self.service, account) {
            Ok(secret) => {
                self.cache_secret(account, &secret)?;
                Ok(Some(secret))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(AppError::credential_failed(format!(
                "Could not read the saved {label} from the macOS Keychain: {error}"
            ))),
        }
    }

    fn delete_secret(&self, account: &str, label: &str) -> Result<(), AppError> {
        match self.backend.delete_password(&self.service, account) {
            Ok(()) | Err(keyring::Error::NoEntry) => {
                self.remove_cached_secret(account)?;
                Ok(())
            }
            Err(error) => Err(AppError::credential_failed(format!(
                "Could not delete the saved {label} from the macOS Keychain: {error}"
            ))),
        }
    }

    fn set_password(&self, connection_id: &str, password: &str) -> Result<(), AppError> {
        self.set_secret(connection_id, password, "password")
    }

    fn get_password(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        self.get_secret(connection_id, "password")
    }

    fn delete_password(&self, connection_id: &str) -> Result<(), AppError> {
        self.delete_secret(connection_id, "password")
    }

    fn set_ssh_secret(&self, connection_id: &str, secret: &str) -> Result<(), AppError> {
        let account = ssh_credential_key(connection_id);
        self.set_secret(&account, secret, "SSH credential")
    }

    fn get_ssh_secret(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        let account = ssh_credential_key(connection_id);
        self.get_secret(&account, "SSH credential")
    }

    fn delete_ssh_secret(&self, connection_id: &str) -> Result<(), AppError> {
        let account = ssh_credential_key(connection_id);
        self.delete_secret(&account, "SSH credential")
    }
}

/// macOS Keychain-backed credential store (`keyring` crate) with a
/// per-process cache.
#[derive(Debug, Clone)]
pub struct KeyringCredentialStore {
    inner: CachedCredentialStore<SystemKeyringBackend>,
}

impl KeyringCredentialStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            inner: CachedCredentialStore::new(service, SystemKeyringBackend),
        }
    }
}

impl Default for KeyringCredentialStore {
    fn default() -> Self {
        Self::new(KEYCHAIN_SERVICE)
    }
}

impl CredentialStore for KeyringCredentialStore {
    fn set_password(&self, connection_id: &str, password: &str) -> Result<(), AppError> {
        self.inner.set_password(connection_id, password)
    }

    fn get_password(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        self.inner.get_password(connection_id)
    }

    fn delete_password(&self, connection_id: &str) -> Result<(), AppError> {
        self.inner.delete_password(connection_id)
    }

    fn set_ssh_secret(&self, connection_id: &str, secret: &str) -> Result<(), AppError> {
        self.inner.set_ssh_secret(connection_id, secret)
    }

    fn get_ssh_secret(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        self.inner.get_ssh_secret(connection_id)
    }

    fn delete_ssh_secret(&self, connection_id: &str) -> Result<(), AppError> {
        self.inner.delete_ssh_secret(connection_id)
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

    pub fn stored_ssh(&self, connection_id: &str) -> Option<String> {
        let key = ssh_credential_key(connection_id);
        self.passwords
            .lock()
            .ok()
            .and_then(|map| map.get(&key).cloned())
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

    fn set_ssh_secret(&self, connection_id: &str, secret: &str) -> Result<(), AppError> {
        let mut passwords = self
            .passwords
            .lock()
            .map_err(|_| AppError::internal("Credential store lock was poisoned."))?;
        passwords.insert(ssh_credential_key(connection_id), secret.to_owned());
        Ok(())
    }

    fn get_ssh_secret(&self, connection_id: &str) -> Result<Option<String>, AppError> {
        let passwords = self
            .passwords
            .lock()
            .map_err(|_| AppError::internal("Credential store lock was poisoned."))?;
        Ok(passwords.get(&ssh_credential_key(connection_id)).cloned())
    }

    fn delete_ssh_secret(&self, connection_id: &str) -> Result<(), AppError> {
        let mut passwords = self
            .passwords
            .lock()
            .map_err(|_| AppError::internal("Credential store lock was poisoned."))?;
        passwords.remove(&ssh_credential_key(connection_id));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Debug, Clone, Default)]
    struct FakeBackend {
        passwords: Arc<Mutex<HashMap<String, String>>>,
        gets: Arc<AtomicUsize>,
        sets: Arc<AtomicUsize>,
        deletes: Arc<AtomicUsize>,
    }

    impl FakeBackend {
        fn seed(&self, connection_id: &str, password: &str) {
            self.passwords
                .lock()
                .expect("fake backend lock")
                .insert(connection_id.to_owned(), password.to_owned());
        }

        fn gets(&self) -> usize {
            self.gets.load(Ordering::SeqCst)
        }

        fn sets(&self) -> usize {
            self.sets.load(Ordering::SeqCst)
        }

        fn deletes(&self) -> usize {
            self.deletes.load(Ordering::SeqCst)
        }
    }

    impl KeyringBackend for FakeBackend {
        fn set_password(
            &self,
            _service: &str,
            account: &str,
            password: &str,
        ) -> Result<(), keyring::Error> {
            self.sets.fetch_add(1, Ordering::SeqCst);
            self.passwords
                .lock()
                .expect("fake backend lock")
                .insert(account.to_owned(), password.to_owned());
            Ok(())
        }

        fn get_password(&self, _service: &str, account: &str) -> Result<String, keyring::Error> {
            self.gets.fetch_add(1, Ordering::SeqCst);
            self.passwords
                .lock()
                .expect("fake backend lock")
                .get(account)
                .cloned()
                .ok_or(keyring::Error::NoEntry)
        }

        fn delete_password(&self, _service: &str, account: &str) -> Result<(), keyring::Error> {
            self.deletes.fetch_add(1, Ordering::SeqCst);
            if self
                .passwords
                .lock()
                .expect("fake backend lock")
                .remove(account)
                .is_some()
            {
                Ok(())
            } else {
                Err(keyring::Error::NoEntry)
            }
        }
    }

    #[test]
    fn caches_reads_and_updates_without_reopening_keychain() {
        let backend = FakeBackend::default();
        backend.seed("conn-1", "old-secret");
        let store = CachedCredentialStore::new("com.dbloon.app", backend.clone());

        assert_eq!(
            store.get_password("conn-1").expect("get"),
            Some("old-secret".to_owned())
        );
        assert_eq!(
            store.get_password("conn-1").expect("cached get"),
            Some("old-secret".to_owned())
        );
        assert_eq!(backend.gets(), 1, "second read must use the cache");

        store
            .set_password("conn-1", "new-secret")
            .expect("set password");
        assert_eq!(backend.sets(), 1);
        assert_eq!(
            store.get_password("conn-1").expect("get after set"),
            Some("new-secret".to_owned())
        );
        assert_eq!(
            backend.gets(),
            1,
            "reading after a successful save must not hit the Keychain"
        );
        assert_eq!(
            backend
                .passwords
                .lock()
                .expect("fake backend lock")
                .get("conn-1")
                .cloned(),
            Some("new-secret".to_owned())
        );

        // Clones share the same cache.
        let clone = store.clone();
        assert_eq!(
            clone.get_password("conn-1").expect("clone get"),
            Some("new-secret".to_owned())
        );
        assert_eq!(backend.gets(), 1);

        store.delete_password("conn-1").expect("delete");
        assert_eq!(backend.deletes(), 1);
        assert_eq!(store.get_password("conn-1").expect("get after delete"), None);
        // Cache miss after delete consults the backend, which reports NoEntry.
        assert_eq!(backend.gets(), 2);
    }

    #[test]
    fn missing_entry_is_not_cached_and_delete_is_idempotent() {
        let backend = FakeBackend::default();
        let store = CachedCredentialStore::new("com.dbloon.app", backend.clone());

        assert_eq!(store.get_password("missing").expect("get missing"), None);
        assert_eq!(store.get_password("missing").expect("get missing again"), None);
        assert_eq!(backend.gets(), 2);

        store.delete_password("missing").expect("delete missing");
        assert_eq!(backend.deletes(), 1);
    }
}

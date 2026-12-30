//! Tauri command adapters. Commands validate IPC input, delegate to
//! `ConnectionManager`, and return structured errors.

pub mod connection;
pub mod export;
pub mod history;
pub mod import;
pub mod local_results;
pub mod query;
pub mod schema;
pub mod session;
pub mod update;
pub mod workspace;

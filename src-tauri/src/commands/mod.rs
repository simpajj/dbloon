//! Tauri command adapters. Commands validate IPC input, delegate to
//! `ConnectionManager`, and return structured errors.

pub mod connection;
pub mod query;
pub mod schema;
pub mod update;

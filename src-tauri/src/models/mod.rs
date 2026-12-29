//! Serialization models shared with the TypeScript frontend.
//!
//! Rust is the source of truth. Types deriving `ts_rs::TS` with `#[ts(export)]`
//! are exported to `src/bindings/` when tests run.

pub mod connection;
pub mod query;
pub mod schema;
pub mod value;

pub use connection::{
    ConnectionConfig, ConnectionId, ConnectionInfo, ConnectionTestResult, DbDriver, SslMode,
};
pub use schema::{ColumnMeta, NodeId, SchemaNode, SchemaNodeKind};
pub use value::CellValue;

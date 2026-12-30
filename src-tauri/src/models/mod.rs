//! Serialization models shared with the TypeScript frontend.
//!
//! Rust is the source of truth. Types deriving `ts_rs::TS` with `#[ts(export)]`
//! are exported to `src/bindings/` when tests run.

pub mod connection;
pub mod export;
pub mod history;
pub mod import;
pub mod query;
pub mod schema;
pub mod session;
pub mod update;
pub mod value;
pub mod workspace;

pub use connection::{
    ConnectionConfig, ConnectionEnvironment, ConnectionId, ConnectionInfo, ConnectionTestResult,
    DbDriver, SshAuthMethod, SslMode, SshConfig,
};
pub use export::{ExportFormat, QueryExportResult};
pub use import::{
    ColumnMapping, ImportErrorMode, ImportMode, ImportPreview, ImportProgress, ImportRequest,
    ImportResult,
};
pub use query::{LocalQueryResult, QueryParam};
pub use history::{HistoryStatus, QueryHistoryEntry};
pub use schema::{
    ColumnMeta, ForeignKeyMeta, NodeId, RelationInfo, SchemaNode, SchemaNodeKind,
};
pub use session::PgSessionInfo;
pub use update::{
    BatchUpdateRequest, BatchUpdateResult, InsertValue, RowDelete, RowInsert, RowUpdate,
    UpdateAssignment,
};
pub use value::CellValue;
pub use workspace::{Workbook, WorkbookQuery, WorkspaceTab};

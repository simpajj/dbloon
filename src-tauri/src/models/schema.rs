use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub type NodeId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub enum SchemaNodeKind {
    Database,
    Schema,
    Folder,
    Table,
    View,
    MaterializedView,
    Column,
    Index,
    Constraint,
    Trigger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct SchemaNode {
    pub id: NodeId,
    pub parent_id: Option<NodeId>,
    pub kind: SchemaNodeKind,
    pub name: String,
    pub detail: Option<String>,
    pub expandable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub type_name: String,
    pub type_oid: Option<u32>,
    pub nullable: Option<bool>,
    pub primary_key: bool,
}

/// Resolved relation metadata used by inline-edit safety checks.
///
/// `schema` is the canonical namespace (PostgreSQL schema name) or `None`
/// for SQLite / unqualified resolution. `columns` is ordered by attnum/cid
/// and carries primary-key membership from the catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RelationInfo {
    pub schema: Option<String>,
    pub name: String,
    pub kind: SchemaNodeKind,
    pub columns: Vec<ColumnMeta>,
}

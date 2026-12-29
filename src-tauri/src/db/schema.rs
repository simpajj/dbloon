//! Driver-agnostic schema node keys and the per-session opaque ID registry.

use std::collections::HashMap;

use uuid::Uuid;

use crate::models::{NodeId, SchemaNode, SchemaNodeKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RelationKind {
    Table,
    View,
    MaterializedView,
}

impl RelationKind {
    pub fn schema_node_kind(self) -> SchemaNodeKind {
        match self {
            Self::Table => SchemaNodeKind::Table,
            Self::View => SchemaNodeKind::View,
            Self::MaterializedView => SchemaNodeKind::MaterializedView,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RelationKey {
    /// PostgreSQL schema name. SQLite relations always use the `main` database
    /// and therefore have no schema name.
    pub schema: Option<String>,
    pub name: String,
    pub kind: RelationKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SchemaFolderKind {
    Tables,
    Views,
    MaterializedViews,
}

impl SchemaFolderKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Tables => "Tables",
            Self::Views => "Views",
            Self::MaterializedViews => "Materialized Views",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DatabaseFolderKind {
    Tables,
    Views,
}

impl DatabaseFolderKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Tables => "Tables",
            Self::Views => "Views",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RelationFolderKind {
    Columns,
    Indexes,
    Constraints,
    Triggers,
}

impl RelationFolderKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Columns => "Columns",
            Self::Indexes => "Indexes",
            Self::Constraints => "Constraints",
            Self::Triggers => "Triggers",
        }
    }
}

/// Structured identity of a schema tree node. `NodeId`s are opaque strings
/// mapped to these keys by a per-session registry.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum NodeKey {
    Database,
    Schema {
        name: String,
    },
    SchemaFolder {
        schema: String,
        kind: SchemaFolderKind,
    },
    DatabaseFolder {
        kind: DatabaseFolderKind,
    },
    Relation(RelationKey),
    RelationFolder {
        relation: RelationKey,
        kind: RelationFolderKind,
    },
    Column {
        relation: RelationKey,
        name: String,
    },
    Index {
        relation: RelationKey,
        name: String,
    },
    Constraint {
        relation: RelationKey,
        name: String,
    },
    Trigger {
        relation: RelationKey,
        name: String,
    },
}

impl NodeKey {
    pub fn schema_node_kind(&self) -> SchemaNodeKind {
        match self {
            Self::Database => SchemaNodeKind::Database,
            Self::Schema { .. } => SchemaNodeKind::Schema,
            Self::SchemaFolder { .. }
            | Self::DatabaseFolder { .. }
            | Self::RelationFolder { .. } => SchemaNodeKind::Folder,
            Self::Relation(relation) => relation.kind.schema_node_kind(),
            Self::Column { .. } => SchemaNodeKind::Column,
            Self::Index { .. } => SchemaNodeKind::Index,
            Self::Constraint { .. } => SchemaNodeKind::Constraint,
            Self::Trigger { .. } => SchemaNodeKind::Trigger,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Database => "main",
            Self::Schema { name } => name,
            Self::SchemaFolder { kind, .. } => kind.label(),
            Self::DatabaseFolder { kind } => kind.label(),
            Self::Relation(relation) => &relation.name,
            Self::RelationFolder { kind, .. } => kind.label(),
            Self::Column { name, .. }
            | Self::Index { name, .. }
            | Self::Constraint { name, .. }
            | Self::Trigger { name, .. } => name,
        }
    }

    pub fn expandable(&self) -> bool {
        !matches!(
            self,
            Self::Column { .. }
                | Self::Index { .. }
                | Self::Constraint { .. }
                | Self::Trigger { .. }
        )
    }

    pub fn relation(&self) -> Option<&RelationKey> {
        match self {
            Self::Relation(relation) | Self::RelationFolder { relation, .. } => Some(relation),
            _ => None,
        }
    }
}

/// A child returned by a driver before it is assigned an opaque `NodeId`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchemaChild {
    pub key: NodeKey,
    pub detail: Option<String>,
}

impl SchemaChild {
    pub fn new(key: NodeKey) -> Self {
        Self { key, detail: None }
    }

    pub fn with_detail(key: NodeKey, detail: Option<String>) -> Self {
        Self { key, detail }
    }
}

/// Formats the human-readable detail shown for a column leaf node.
pub fn column_detail(type_name: &str, nullable: Option<bool>, primary_key: bool) -> Option<String> {
    let mut parts = Vec::new();
    if !type_name.trim().is_empty() {
        parts.push(type_name.to_owned());
    }
    if matches!(nullable, Some(false)) {
        parts.push("NOT NULL".to_owned());
    }
    if primary_key {
        parts.push("PK".to_owned());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" "))
    }
}

/// Per-session map between opaque `NodeId`s and structured `NodeKey`s.
///
/// The same key always receives the same ID for the lifetime of the session,
/// and IDs from another session (or from before a reconnect) never resolve.
#[derive(Debug, Default)]
pub struct NodeRegistry {
    by_key: HashMap<NodeKey, NodeId>,
    by_id: HashMap<NodeId, NodeKey>,
}

impl NodeRegistry {
    pub fn intern(&mut self, key: NodeKey) -> NodeId {
        if let Some(existing) = self.by_key.get(&key) {
            return existing.clone();
        }
        let id = Uuid::new_v4().to_string();
        self.by_id.insert(id.clone(), key.clone());
        self.by_key.insert(key, id.clone());
        id
    }

    pub fn resolve(&self, node_id: &str) -> Option<&NodeKey> {
        self.by_id.get(node_id)
    }

    /// Discards every registered node ID (used when a session is closed or
    /// its connection is disconnected).
    pub fn clear(&mut self) {
        self.by_key.clear();
        self.by_id.clear();
    }

    pub fn to_node(
        &mut self,
        key: NodeKey,
        parent_id: Option<NodeId>,
        detail: Option<String>,
    ) -> SchemaNode {
        let kind = key.schema_node_kind();
        let name = key.name().to_owned();
        let expandable = key.expandable();
        let id = self.intern(key);
        SchemaNode {
            id,
            parent_id,
            kind,
            name,
            detail,
            expandable,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_reuses_ids_for_the_same_key_only() {
        let mut registry = NodeRegistry::default();
        let table = NodeKey::Relation(RelationKey {
            schema: None,
            name: "users".to_owned(),
            kind: RelationKind::Table,
        });
        let column = NodeKey::Column {
            relation: RelationKey {
                schema: None,
                name: "users".to_owned(),
                kind: RelationKind::Table,
            },
            name: "id".to_owned(),
        };

        let table_id = registry.intern(table.clone());
        let column_id = registry.intern(column.clone());
        assert_eq!(table_id, registry.intern(table));
        assert_eq!(column_id, registry.intern(column));
        assert_ne!(table_id, column_id);

        let node = registry.to_node(NodeKey::Database, None, None);
        assert_eq!(node.kind, SchemaNodeKind::Database);
        assert_eq!(node.name, "main");
        assert!(node.expandable);
        assert_eq!(registry.resolve(&node.id), Some(&NodeKey::Database));
        assert!(registry.resolve("missing").is_none());

        registry.clear();
        assert!(registry.resolve(&node.id).is_none());
        assert_eq!(registry.intern(NodeKey::Database), registry.intern(NodeKey::Database));
        assert_ne!(registry.intern(NodeKey::Database), node.id);
    }
}

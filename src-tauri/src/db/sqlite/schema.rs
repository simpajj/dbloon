//! SQLite schema introspection using `sqlite_master` and `PRAGMA` queries.
//!
//! All SQLite database work runs through `spawn_blocking` while reusing the
//! session's shared `rusqlite::Connection`.

use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};

use crate::db::schema::{
    column_detail, DatabaseFolderKind, NodeKey, RelationFolderKind, RelationKey, RelationKind,
    SchemaChild,
};
use crate::error::{AppError, ErrorCode};
use crate::models::{ColumnMeta, ForeignKeyMeta, RelationInfo};

pub async fn get_roots(connection: Arc<Mutex<Connection>>) -> Result<Vec<SchemaChild>, AppError> {
    run_blocking(connection, |_connection| {
        Ok(vec![SchemaChild::new(NodeKey::Database)])
    })
    .await
}

pub async fn get_children(
    connection: Arc<Mutex<Connection>>,
    key: NodeKey,
) -> Result<Vec<SchemaChild>, AppError> {
    run_blocking(connection, move |connection| {
        children_inner(connection, &key)
    })
    .await
}

pub async fn get_columns(
    connection: Arc<Mutex<Connection>>,
    relation: RelationKey,
) -> Result<Vec<ColumnMeta>, AppError> {
    run_blocking(connection, move |connection| {
        fetch_columns_inner(connection, &relation)
    })
    .await
}

/// Returns the stored DDL for a table, view, index, or trigger.
pub async fn get_ddl(connection: Arc<Mutex<Connection>>, key: NodeKey) -> Result<String, AppError> {
    run_blocking(connection, move |connection| ddl_inner(connection, &key)).await
}

fn ddl_inner(connection: &Connection, key: &NodeKey) -> Result<String, AppError> {
    let (object_type, name) = match key {
        NodeKey::Relation(relation) => {
            ensure_relation(connection, relation)?;
            let object_type = match relation.kind {
                RelationKind::Table => "table",
                RelationKind::View => "view",
                RelationKind::MaterializedView => {
                    return Err(AppError::new(
                        ErrorCode::SchemaFailed,
                        "SQLite does not support materialized views.",
                    ));
                }
            };
            (object_type, relation.name.as_str())
        }
        NodeKey::Index { relation, name } => {
            ensure_relation(connection, relation)?;
            ("index", name.as_str())
        }
        NodeKey::Trigger { relation, name } => {
            ensure_relation(connection, relation)?;
            ("trigger", name.as_str())
        }
        _ => {
            return Err(AppError::invalid_request(
                "schema_get_ddl requires a table, view, materialized view, index, or trigger node.",
            ));
        }
    };

    let sql = connection
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = ?1 AND name = ?2 LIMIT 1",
            params![object_type, name],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(map_sqlite_schema_error)?;

    match sql {
        Some(Some(sql)) if !sql.trim().is_empty() => Ok(sql),
        Some(_) => Err(AppError::new(
            ErrorCode::SchemaFailed,
            format!("DDL is not available for SQLite {object_type} '{name}'."),
        )),
        None => Err(AppError::new(
            ErrorCode::SchemaFailed,
            format!("SQLite {object_type} '{name}' was not found."),
        )),
    }
}

/// Resolves a table or view by name and returns its catalog column metadata.
pub async fn get_relation_info(
    connection: Arc<Mutex<Connection>>,
    schema: Option<String>,
    name: String,
) -> Result<RelationInfo, AppError> {
    run_blocking(connection, move |connection| {
        relation_info_inner(connection, schema.as_deref(), &name)
    })
    .await
}

fn relation_info_inner(
    connection: &Connection,
    schema: Option<&str>,
    name: &str,
) -> Result<RelationInfo, AppError> {
    if let Some(schema) = schema {
        if !schema.eq_ignore_ascii_case("main") {
            return Err(AppError::new(
                ErrorCode::SchemaFailed,
                format!("SQLite relation '{schema}.{name}' is not in the main database."),
            ));
        }
    }
    let found = connection
        .query_row(
            "SELECT name, type
             FROM sqlite_master
             WHERE type IN ('table', 'view')
               AND name = ?1 COLLATE NOCASE
               AND name NOT LIKE 'sqlite_%'
             LIMIT 1",
            params![name],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(map_sqlite_schema_error)?;

    let Some((actual_name, object_type)) = found else {
        return Err(AppError::new(
            ErrorCode::SchemaFailed,
            format!("Relation '{name}' was not found."),
        ));
    };
    let relation_kind = match object_type.as_str() {
        "table" => RelationKind::Table,
        _ => RelationKind::View,
    };
    let relation = RelationKey {
        schema: None,
        name: actual_name.clone(),
        kind: relation_kind,
    };
    let columns = fetch_columns_inner(connection, &relation)?;
    Ok(RelationInfo {
        schema: None,
        name: actual_name,
        kind: relation_kind.schema_node_kind(),
        columns,
    })
}

async fn run_blocking<T, F>(connection: Arc<Mutex<Connection>>, operation: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> Result<T, AppError> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let connection = connection
            .lock()
            .map_err(|_| AppError::internal("SQLite connection lock was poisoned."))?;
        operation(&connection)
    })
    .await
    .map_err(|error| {
        AppError::internal(format!("SQLite schema task failed to complete: {error}"))
    })?
}

fn children_inner(connection: &Connection, key: &NodeKey) -> Result<Vec<SchemaChild>, AppError> {
    match key {
        NodeKey::Database => Ok(vec![
            SchemaChild::new(NodeKey::DatabaseFolder {
                kind: DatabaseFolderKind::Tables,
            }),
            SchemaChild::new(NodeKey::DatabaseFolder {
                kind: DatabaseFolderKind::Views,
            }),
        ]),
        NodeKey::DatabaseFolder { kind } => list_relations(connection, *kind),
        NodeKey::Relation(relation) => {
            ensure_relation(connection, relation)?;
            Ok(vec![
                SchemaChild::new(NodeKey::RelationFolder {
                    relation: relation.clone(),
                    kind: RelationFolderKind::Columns,
                }),
                SchemaChild::new(NodeKey::RelationFolder {
                    relation: relation.clone(),
                    kind: RelationFolderKind::Indexes,
                }),
                SchemaChild::new(NodeKey::RelationFolder {
                    relation: relation.clone(),
                    kind: RelationFolderKind::Triggers,
                }),
            ])
        }
        NodeKey::RelationFolder { relation, kind } => match kind {
            RelationFolderKind::Columns => {
                let columns = fetch_columns_inner(connection, relation)?;
                Ok(columns
                    .into_iter()
                    .map(|column| {
                        let detail =
                            column_detail(&column.type_name, column.nullable, column.primary_key);
                        SchemaChild::with_detail(
                            NodeKey::Column {
                                relation: relation.clone(),
                                name: column.name,
                            },
                            detail,
                        )
                    })
                    .collect())
            }
            RelationFolderKind::Indexes => {
                ensure_relation(connection, relation)?;
                list_indexes(connection, relation)
            }
            RelationFolderKind::Triggers => {
                ensure_relation(connection, relation)?;
                list_triggers(connection, relation)
            }
            RelationFolderKind::Constraints => Err(AppError::invalid_request(
                "SQLite schema nodes do not include a Constraints folder.",
            )),
        },
        _ => Err(AppError::invalid_request(
            "Unsupported schema node for SQLite.",
        )),
    }
}

fn list_relations(
    connection: &Connection,
    kind: DatabaseFolderKind,
) -> Result<Vec<SchemaChild>, AppError> {
    let (object_type, relation_kind) = match kind {
        DatabaseFolderKind::Tables => ("table", RelationKind::Table),
        DatabaseFolderKind::Views => ("view", RelationKind::View),
    };
    let mut statement = connection
        .prepare(
            "SELECT name
             FROM sqlite_master
             WHERE type = ?1
               AND name NOT LIKE 'sqlite_%'
             ORDER BY name",
        )
        .map_err(map_sqlite_schema_error)?;
    let names = statement
        .query_map(params![object_type], |row| row.get::<_, String>(0))
        .map_err(map_sqlite_schema_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sqlite_schema_error)?;

    Ok(names
        .into_iter()
        .map(|name| {
            SchemaChild::new(NodeKey::Relation(RelationKey {
                schema: None,
                name,
                kind: relation_kind,
            }))
        })
        .collect())
}

fn list_indexes(
    connection: &Connection,
    relation: &RelationKey,
) -> Result<Vec<SchemaChild>, AppError> {
    let sql = format!("PRAGMA index_list({})", quote_identifier(&relation.name));
    let mut statement = connection.prepare(&sql).map_err(map_sqlite_schema_error)?;
    let mut names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(map_sqlite_schema_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sqlite_schema_error)?;
    names.sort();

    Ok(names
        .into_iter()
        .map(|name| {
            SchemaChild::new(NodeKey::Index {
                relation: relation.clone(),
                name,
            })
        })
        .collect())
}

fn list_triggers(
    connection: &Connection,
    relation: &RelationKey,
) -> Result<Vec<SchemaChild>, AppError> {
    let mut statement = connection
        .prepare(
            "SELECT name
             FROM sqlite_master
             WHERE type = 'trigger'
               AND tbl_name = ?1
               AND name NOT LIKE 'sqlite_%'
             ORDER BY name",
        )
        .map_err(map_sqlite_schema_error)?;
    let names = statement
        .query_map(params![&relation.name], |row| row.get::<_, String>(0))
        .map_err(map_sqlite_schema_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sqlite_schema_error)?;

    Ok(names
        .into_iter()
        .map(|name| {
            SchemaChild::new(NodeKey::Trigger {
                relation: relation.clone(),
                name,
            })
        })
        .collect())
}

fn fetch_columns_inner(
    connection: &Connection,
    relation: &RelationKey,
) -> Result<Vec<ColumnMeta>, AppError> {
    ensure_relation(connection, relation)?;
    let sql = format!("PRAGMA table_info({})", quote_identifier(&relation.name));
    let mut statement = connection.prepare(&sql).map_err(map_sqlite_schema_error)?;
    let mut columns = statement
        .query_map([], |row| {
            let cid: i64 = row.get(0)?;
            let name: String = row.get(1)?;
            let type_name: Option<String> = row.get(2)?;
            let notnull: i64 = row.get(3)?;
            let pk: i64 = row.get(5)?;
            Ok((
                cid,
                ColumnMeta {
                    name,
                    type_name: type_name.unwrap_or_default(),
                    type_oid: None,
                    nullable: Some(notnull == 0),
                    primary_key: pk > 0,
                },
            ))
        })
        .map_err(map_sqlite_schema_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sqlite_schema_error)?;
    columns.sort_by_key(|(cid, _)| *cid);

    Ok(columns.into_iter().map(|(_, column)| column).collect())
}

/// Foreign-key metadata for a SQLite table. Exposed for completeness even
/// though the current schema tree has no SQLite Constraints folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignKeyInfo {
    pub id: i64,
    pub seq: i64,
    pub table: String,
    pub from: String,
    pub to: Option<String>,
    pub on_update: String,
    pub on_delete: String,
    pub match_type: String,
}

pub fn fetch_foreign_keys(
    connection: &Connection,
    relation: &RelationKey,
) -> Result<Vec<ForeignKeyInfo>, AppError> {
    ensure_relation(connection, relation)?;
    let sql = format!(
        "PRAGMA foreign_key_list({})",
        quote_identifier(&relation.name)
    );
    let mut statement = connection.prepare(&sql).map_err(map_sqlite_schema_error)?;
    let keys = statement
        .query_map([], |row| {
            Ok(ForeignKeyInfo {
                id: row.get(0)?,
                seq: row.get(1)?,
                table: row.get(2)?,
                from: row.get(3)?,
                to: row.get(4)?,
                on_update: row.get(5)?,
                on_delete: row.get(6)?,
                match_type: row.get(7)?,
            })
        })
        .map_err(map_sqlite_schema_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sqlite_schema_error)?;
    Ok(keys)
}

/// Returns column-to-column foreign-key mappings for a SQLite table using
/// `PRAGMA foreign_key_list` with a safely quoted identifier.
pub async fn get_foreign_keys(
    connection: Arc<Mutex<Connection>>,
    schema: Option<String>,
    table: String,
) -> Result<Vec<ForeignKeyMeta>, AppError> {
    run_blocking(connection, move |connection| {
        foreign_keys_inner(connection, schema.as_deref(), &table)
    })
    .await
}

fn foreign_keys_inner(
    connection: &Connection,
    schema: Option<&str>,
    name: &str,
) -> Result<Vec<ForeignKeyMeta>, AppError> {
    if let Some(schema) = schema {
        if !schema.eq_ignore_ascii_case("main") {
            return Err(AppError::new(
                ErrorCode::SchemaFailed,
                format!("SQLite relation '{schema}.{name}' is not in the main database."),
            ));
        }
    }
    let relation = resolve_relation(connection, name)?;
    let mut infos = fetch_foreign_keys(connection, &relation)?;
    infos.sort_by_key(|info| (info.id, info.seq));

    let mut foreign_keys = Vec::with_capacity(infos.len());
    for info in infos {
        let referenced_column = match info.to {
            Some(column) if !column.is_empty() => column,
            _ => default_referenced_column(connection, &info.table, info.seq)?,
        };
        foreign_keys.push(ForeignKeyMeta {
            column: info.from,
            referenced_schema: None,
            referenced_table: info.table,
            referenced_column,
            constraint_name: None,
        });
    }
    Ok(foreign_keys)
}

fn resolve_relation(connection: &Connection, name: &str) -> Result<RelationKey, AppError> {
    let found = connection
        .query_row(
            "SELECT name, type
             FROM sqlite_master
             WHERE type IN ('table', 'view')
               AND name = ?1 COLLATE NOCASE
               AND name NOT LIKE 'sqlite_%'
             LIMIT 1",
            params![name],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(map_sqlite_schema_error)?;
    let Some((actual_name, object_type)) = found else {
        return Err(AppError::new(
            ErrorCode::SchemaFailed,
            format!("Relation '{name}' was not found."),
        ));
    };
    let kind = if object_type == "table" {
        RelationKind::Table
    } else {
        RelationKind::View
    };
    Ok(RelationKey {
        schema: None,
        name: actual_name,
        kind,
    })
}

/// SQLite omits `to` in `PRAGMA foreign_key_list` when the constraint
/// references the parent table without naming columns; in that case the
/// target is the parent's primary key at the same key position (or `rowid`).
fn default_referenced_column(
    connection: &Connection,
    referenced_table: &str,
    seq: i64,
) -> Result<String, AppError> {
    let sql = format!(
        "PRAGMA table_info({})",
        quote_identifier(referenced_table)
    );
    let mut statement = connection.prepare(&sql).map_err(map_sqlite_schema_error)?;
    let mut pk_columns = statement
        .query_map([], |row| {
            Ok((row.get::<_, i64>(5)?, row.get::<_, String>(1)?))
        })
        .map_err(map_sqlite_schema_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_sqlite_schema_error)?;
    pk_columns.retain(|(pk, _)| *pk > 0);
    pk_columns.sort_by_key(|(pk, _)| *pk);
    if pk_columns.is_empty() {
        return Ok("rowid".to_owned());
    }
    let index = usize::try_from(seq).unwrap_or(0);
    Ok(pk_columns
        .get(index)
        .map(|(_, name)| name.clone())
        .unwrap_or_else(|| pk_columns[0].1.clone()))
}

fn ensure_relation(connection: &Connection, relation: &RelationKey) -> Result<(), AppError> {
    let expected_type = match relation.kind {
        RelationKind::Table => "table",
        RelationKind::View => "view",
        RelationKind::MaterializedView => {
            return Err(AppError::new(
                ErrorCode::SchemaFailed,
                "SQLite does not support materialized views.",
            ));
        }
    };
    let found = connection
        .query_row(
            "SELECT type
             FROM sqlite_master
             WHERE name = ?1 AND type IN ('table', 'view')
             LIMIT 1",
            params![&relation.name],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(map_sqlite_schema_error)?;

    match found {
        Some(found) if found == expected_type => Ok(()),
        _ => Err(AppError::new(
            ErrorCode::SchemaFailed,
            format!("Relation '{}' no longer exists.", relation.name),
        )),
    }
}

fn quote_identifier(name: &str) -> String {
    let mut quoted = String::with_capacity(name.len() + 2);
    quoted.push('"');
    for character in name.chars() {
        if character == '"' {
            quoted.push('"');
        }
        quoted.push(character);
    }
    quoted.push('"');
    quoted
}

fn map_sqlite_schema_error(error: rusqlite::Error) -> AppError {
    match error {
        rusqlite::Error::SqliteFailure(ffi_error, description) => {
            let message = description.unwrap_or_else(|| "SQLite schema query failed.".to_owned());
            let mut app_error = AppError::new(ErrorCode::SchemaFailed, message);
            app_error.native_code = Some(i64::from(ffi_error.extended_code.get()));
            app_error
        }
        other => AppError::new(ErrorCode::SchemaFailed, other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_identifier_escapes_embedded_quotes() {
        assert_eq!(quote_identifier("users"), "\"users\"");
        assert_eq!(quote_identifier("weird\"name"), "\"weird\"\"name\"");
    }

    #[test]
    fn foreign_key_list_uses_quoted_identifier_and_returns_rows() {
        let connection = Connection::open_in_memory().expect("open in-memory sqlite");
        connection
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE parents (id INTEGER PRIMARY KEY);
                 CREATE TABLE children (
                     id INTEGER PRIMARY KEY,
                     parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE
                 );",
            )
            .expect("create tables");
        let relation = RelationKey {
            schema: None,
            name: "children".to_owned(),
            kind: RelationKind::Table,
        };
        let keys = fetch_foreign_keys(&connection, &relation).expect("foreign keys");
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].table, "parents");
        assert_eq!(keys[0].from, "parent_id");
        assert_eq!(keys[0].to.as_deref(), Some("id"));
        assert_eq!(keys[0].on_delete, "CASCADE");
    }

    #[test]
    fn foreign_key_meta_handles_composite_implicit_and_quoted_targets() {
        let connection = Connection::open_in_memory().expect("open in-memory sqlite");
        connection
            .execute_batch(
                r#"PRAGMA foreign_keys = ON;
                 CREATE TABLE single_parents (id INTEGER PRIMARY KEY);
                 CREATE TABLE parents (
                     tenant_id INTEGER NOT NULL,
                     id INTEGER NOT NULL,
                     PRIMARY KEY (tenant_id, id)
                 );
                 CREATE TABLE "weird""parents" ("weird""id" INTEGER PRIMARY KEY);
                 CREATE TABLE children (
                     id INTEGER PRIMARY KEY,
                     parent_id INTEGER,
                     parent_tenant INTEGER,
                     implicit_parent INTEGER REFERENCES single_parents,
                     weird_parent INTEGER REFERENCES "weird""parents"("weird""id"),
                     FOREIGN KEY (parent_id, parent_tenant) REFERENCES parents(id, tenant_id)
                 );"#,
            )
            .expect("create tables");

        let keys = foreign_keys_inner(&connection, Some("main"), "CHILDREN")
            .expect("foreign key metadata");
        assert_eq!(keys.len(), 4);

        let by_column = |column: &str| {
            keys.iter()
                .find(|key| key.column == column)
                .unwrap_or_else(|| panic!("missing foreign key for {column}"))
        };

        let implicit = by_column("implicit_parent");
        assert_eq!(implicit.referenced_table, "single_parents");
        assert_eq!(implicit.referenced_column, "id");
        assert_eq!(implicit.referenced_schema, None);
        assert_eq!(implicit.constraint_name, None);

        let composite_id = by_column("parent_id");
        assert_eq!(composite_id.referenced_table, "parents");
        assert_eq!(composite_id.referenced_column, "id");

        let composite_tenant = by_column("parent_tenant");
        assert_eq!(composite_tenant.referenced_table, "parents");
        assert_eq!(composite_tenant.referenced_column, "tenant_id");

        let weird = by_column("weird_parent");
        assert_eq!(weird.referenced_table, "weird\"parents");
        assert_eq!(weird.referenced_column, "weird\"id");

        let other_schema = foreign_keys_inner(&connection, Some("other"), "children")
            .expect_err("non-main schema");
        assert_eq!(other_schema.code, ErrorCode::SchemaFailed);
    }
}

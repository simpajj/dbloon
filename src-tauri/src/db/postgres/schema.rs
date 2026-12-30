//! PostgreSQL schema introspection using `pg_catalog` with bound parameters.

use tokio_postgres::Client;

use crate::db::schema::{
    column_detail, NodeKey, RelationFolderKind, RelationKey, RelationKind, SchemaChild,
    SchemaFolderKind,
};
use crate::error::{AppError, ErrorCode};
use crate::models::{ColumnMeta, ForeignKeyMeta, RelationInfo, SchemaNodeKind};

/// Lists connectable, non-template databases on this PostgreSQL cluster.
pub async fn list_databases(client: &Client) -> Result<Vec<String>, AppError> {
    let rows = client
        .query(
            "SELECT datname
             FROM pg_catalog.pg_database
             WHERE datistemplate = false
               AND datallowconn = true
             ORDER BY datname",
            &[],
        )
        .await
        .map_err(map_schema_error)?;
    Ok(rows.into_iter().map(|row| row.get(0)).collect())
}

pub async fn get_roots(client: &Client) -> Result<Vec<SchemaChild>, AppError> {
    let rows = client
        .query(
            "SELECT n.nspname
             FROM pg_catalog.pg_namespace n
             WHERE n.nspname <> 'pg_catalog'
               AND n.nspname <> 'information_schema'
               AND n.nspname <> 'pg_toast'
               AND n.nspname NOT LIKE 'pg_temp_%'
               AND n.nspname NOT LIKE 'pg_toast_temp_%'
             ORDER BY n.nspname",
            &[],
        )
        .await
        .map_err(map_schema_error)?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let name: String = row.get(0);
            SchemaChild::new(NodeKey::Schema { name })
        })
        .collect())
}

pub async fn get_children(client: &Client, key: &NodeKey) -> Result<Vec<SchemaChild>, AppError> {
    match key {
        NodeKey::Schema { name } => Ok(vec![
            SchemaChild::new(NodeKey::SchemaFolder {
                schema: name.clone(),
                kind: SchemaFolderKind::Tables,
            }),
            SchemaChild::new(NodeKey::SchemaFolder {
                schema: name.clone(),
                kind: SchemaFolderKind::Views,
            }),
            SchemaChild::new(NodeKey::SchemaFolder {
                schema: name.clone(),
                kind: SchemaFolderKind::MaterializedViews,
            }),
        ]),
        NodeKey::SchemaFolder { schema, kind } => list_relations(client, schema, *kind).await,
        NodeKey::Relation(relation) => {
            ensure_relation(client, relation).await?;
            Ok(relation_folders(relation, true))
        }
        NodeKey::RelationFolder { relation, kind } => {
            list_relation_folder(client, relation, *kind).await
        }
        _ => Err(AppError::invalid_request(
            "Unsupported schema node for PostgreSQL.",
        )),
    }
}

pub async fn get_columns(
    client: &Client,
    relation: &RelationKey,
) -> Result<Vec<ColumnMeta>, AppError> {
    ensure_relation(client, relation).await?;
    fetch_columns(client, relation).await
}


/// Resolves a table or view by name and returns its catalog column metadata.
pub async fn get_relation_info(
    client: &Client,
    schema: Option<&str>,
    name: &str,
) -> Result<RelationInfo, AppError> {
    let (nspname, relname, relkind): (String, String, String) = if let Some(schema) = schema {
        let row = client
            .query_opt(
                "SELECT n.nspname, c.relname, c.relkind::text
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relname = $2
                   AND c.relkind IN ('r', 'p', 'v', 'm')
                 LIMIT 1",
                &[&schema, &name],
            )
            .await
            .map_err(map_schema_error)?;
        match row {
            Some(row) => (row.get(0), row.get(1), row.get(2)),
            None => {
                return Err(AppError::new(
                    ErrorCode::SchemaFailed,
                    format!("Relation '{schema}.{name}' was not found."),
                ));
            }
        }
    } else {
        let row = client
            .query_opt(
                "SELECT n.nspname, c.relname, c.relkind::text
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relname = $1
                   AND c.relkind IN ('r', 'p', 'v', 'm')
                   AND pg_catalog.pg_table_is_visible(c.oid)
                 ORDER BY n.nspname
                 LIMIT 1",
                &[&name],
            )
            .await
            .map_err(map_schema_error)?;
        match row {
            Some(row) => (row.get(0), row.get(1), row.get(2)),
            None => {
                return Err(AppError::new(
                    ErrorCode::SchemaFailed,
                    format!("Relation '{name}' was not found."),
                ));
            }
        }
    };

    let relation_kind = match relkind.as_str() {
        "r" | "p" => RelationKind::Table,
        "v" => RelationKind::View,
        "m" => RelationKind::MaterializedView,
        _ => {
            return Err(AppError::new(
                ErrorCode::SchemaFailed,
                format!("Relation '{nspname}.{relname}' is not a table or view."),
            ));
        }
    };
    let relation = RelationKey {
        schema: Some(nspname.clone()),
        name: relname.clone(),
        kind: relation_kind,
    };
    let columns = fetch_columns(client, &relation).await?;
    let kind: SchemaNodeKind = relation_kind.schema_node_kind();
    Ok(RelationInfo {
        schema: Some(nspname),
        name: relname,
        kind,
        columns,
    })
}

/// Returns column-to-column foreign-key mappings for a table or view.
///
/// Composite constraints are expanded with `unnest(conkey, confkey)` so each
/// source column is paired with its matching referenced column by ordinality.
pub async fn get_foreign_keys(
    client: &Client,
    schema: Option<&str>,
    table: &str,
) -> Result<Vec<ForeignKeyMeta>, AppError> {
    let relation_oid = resolve_relation_oid(client, schema, table).await?;
    let rows = client
        .query(
            "SELECT src_att.attname,
                    ref_ns.nspname,
                    ref_rel.relname,
                    ref_att.attname,
                    con.conname
             FROM pg_catalog.pg_constraint con
             CROSS JOIN LATERAL unnest(con.conkey, con.confkey)
                 WITH ORDINALITY AS key_pair(src_attnum, ref_attnum, ordinality)
             JOIN pg_catalog.pg_attribute src_att
               ON src_att.attrelid = con.conrelid
              AND src_att.attnum = key_pair.src_attnum
             JOIN pg_catalog.pg_attribute ref_att
               ON ref_att.attrelid = con.confrelid
              AND ref_att.attnum = key_pair.ref_attnum
             JOIN pg_catalog.pg_class ref_rel ON ref_rel.oid = con.confrelid
             JOIN pg_catalog.pg_namespace ref_ns ON ref_ns.oid = ref_rel.relnamespace
             WHERE con.conrelid = $1
               AND con.contype = 'f'
               AND src_att.attnum > 0
               AND NOT src_att.attisdropped
               AND ref_att.attnum > 0
               AND NOT ref_att.attisdropped
             ORDER BY con.conname, key_pair.ordinality",
            &[&relation_oid],
        )
        .await
        .map_err(map_schema_error)?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let column: String = row.get(0);
            let referenced_schema: String = row.get(1);
            let referenced_table: String = row.get(2);
            let referenced_column: String = row.get(3);
            let constraint_name: String = row.get(4);
            ForeignKeyMeta {
                column,
                referenced_schema: Some(referenced_schema),
                referenced_table,
                referenced_column,
                constraint_name: Some(constraint_name),
            }
        })
        .collect())
}

async fn resolve_relation_oid(
    client: &Client,
    schema: Option<&str>,
    table: &str,
) -> Result<u32, AppError> {
    let row = if let Some(schema) = schema {
        client
            .query_opt(
                "SELECT c.oid
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1
                   AND c.relname = $2
                   AND c.relkind IN ('r', 'p', 'v', 'm')
                 LIMIT 1",
                &[&schema, &table],
            )
            .await
            .map_err(map_schema_error)?
    } else {
        client
            .query_opt(
                "SELECT c.oid
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE c.relname = $1
                   AND c.relkind IN ('r', 'p', 'v', 'm')
                   AND pg_catalog.pg_table_is_visible(c.oid)
                 ORDER BY n.nspname
                 LIMIT 1",
                &[&table],
            )
            .await
            .map_err(map_schema_error)?
    };

    match row {
        Some(row) => Ok(row.get(0)),
        None => {
            let display = match schema {
                Some(schema) => format!("{schema}.{table}"),
                None => table.to_owned(),
            };
            Err(AppError::new(
                ErrorCode::SchemaFailed,
                format!("Relation '{display}' was not found."),
            ))
        }
    }
}

fn relation_folders(relation: &RelationKey, include_constraints: bool) -> Vec<SchemaChild> {
    let mut folders = vec![
        SchemaChild::new(NodeKey::RelationFolder {
            relation: relation.clone(),
            kind: RelationFolderKind::Columns,
        }),
        SchemaChild::new(NodeKey::RelationFolder {
            relation: relation.clone(),
            kind: RelationFolderKind::Indexes,
        }),
    ];
    if include_constraints {
        folders.push(SchemaChild::new(NodeKey::RelationFolder {
            relation: relation.clone(),
            kind: RelationFolderKind::Constraints,
        }));
    }
    folders.push(SchemaChild::new(NodeKey::RelationFolder {
        relation: relation.clone(),
        kind: RelationFolderKind::Triggers,
    }));
    folders
}

async fn list_relations(
    client: &Client,
    schema: &str,
    kind: SchemaFolderKind,
) -> Result<Vec<SchemaChild>, AppError> {
    let (sql, relation_kind) = match kind {
        SchemaFolderKind::Tables => (
            "SELECT c.relname
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
             ORDER BY c.relname",
            RelationKind::Table,
        ),
        SchemaFolderKind::Views => (
            "SELECT c.relname
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind = 'v'
             ORDER BY c.relname",
            RelationKind::View,
        ),
        SchemaFolderKind::MaterializedViews => (
            "SELECT c.relname
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind = 'm'
             ORDER BY c.relname",
            RelationKind::MaterializedView,
        ),
    };

    let rows = client
        .query(sql, &[&schema])
        .await
        .map_err(map_schema_error)?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let name: String = row.get(0);
            SchemaChild::new(NodeKey::Relation(RelationKey {
                schema: Some(schema.to_owned()),
                name,
                kind: relation_kind,
            }))
        })
        .collect())
}

async fn list_relation_folder(
    client: &Client,
    relation: &RelationKey,
    kind: RelationFolderKind,
) -> Result<Vec<SchemaChild>, AppError> {
    match kind {
        RelationFolderKind::Columns => {
            let columns = get_columns(client, relation).await?;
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
            ensure_relation(client, relation).await?;
            let schema = require_schema(relation)?;
            let rows = client
                .query(
                    "SELECT ic.relname
                     FROM pg_catalog.pg_index i
                     JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
                     JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
                     JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
                     WHERE n.nspname = $1 AND tc.relname = $2
                     ORDER BY ic.relname",
                    &[&schema, &relation.name],
                )
                .await
                .map_err(map_schema_error)?;
            Ok(rows
                .into_iter()
                .map(|row| {
                    let name: String = row.get(0);
                    SchemaChild::new(NodeKey::Index {
                        relation: relation.clone(),
                        name,
                    })
                })
                .collect())
        }
        RelationFolderKind::Constraints => {
            ensure_relation(client, relation).await?;
            let schema = require_schema(relation)?;
            let rows = client
                .query(
                    "SELECT con.conname
                     FROM pg_catalog.pg_constraint con
                     JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = $1 AND c.relname = $2
                     ORDER BY con.conname",
                    &[&schema, &relation.name],
                )
                .await
                .map_err(map_schema_error)?;
            Ok(rows
                .into_iter()
                .map(|row| {
                    let name: String = row.get(0);
                    SchemaChild::new(NodeKey::Constraint {
                        relation: relation.clone(),
                        name,
                    })
                })
                .collect())
        }
        RelationFolderKind::Triggers => {
            ensure_relation(client, relation).await?;
            let schema = require_schema(relation)?;
            let rows = client
                .query(
                    "SELECT t.tgname
                     FROM pg_catalog.pg_trigger t
                     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
                     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal
                     ORDER BY t.tgname",
                    &[&schema, &relation.name],
                )
                .await
                .map_err(map_schema_error)?;
            Ok(rows
                .into_iter()
                .map(|row| {
                    let name: String = row.get(0);
                    SchemaChild::new(NodeKey::Trigger {
                        relation: relation.clone(),
                        name,
                    })
                })
                .collect())
        }
    }
}

async fn fetch_columns(
    client: &Client,
    relation: &RelationKey,
) -> Result<Vec<ColumnMeta>, AppError> {
    let schema = require_schema(relation)?;
    let rows = client
        .query(
            "SELECT a.attname,
                    pg_catalog.format_type(a.atttypid, a.atttypmod) AS type_name,
                    a.atttypid::oid AS type_oid,
                    NOT a.attnotnull AS nullable,
                    EXISTS (
                        SELECT 1
                        FROM pg_catalog.pg_constraint con
                        WHERE con.conrelid = a.attrelid
                          AND con.contype = 'p'
                          AND a.attnum = ANY(con.conkey)
                    ) AS primary_key
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND c.relname = $2
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&schema, &relation.name],
        )
        .await
        .map_err(map_schema_error)?;

    Ok(rows
        .into_iter()
        .map(|row| {
            let name: String = row.get(0);
            let type_name: String = row.get(1);
            let type_oid: u32 = row.get(2);
            let nullable: bool = row.get(3);
            let primary_key: bool = row.get(4);
            ColumnMeta {
                name,
                type_name,
                type_oid: Some(type_oid),
                nullable: Some(nullable),
                primary_key,
            }
        })
        .collect())
}

fn require_schema(relation: &RelationKey) -> Result<&str, AppError> {
    relation
        .schema
        .as_deref()
        .ok_or_else(|| AppError::new(ErrorCode::SchemaFailed, "Relation is missing a schema."))
}

async fn ensure_relation(client: &Client, relation: &RelationKey) -> Result<(), AppError> {
    let schema = require_schema(relation)?;
    let row = client
        .query_opt(
            "SELECT c.relkind::text
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema, &relation.name],
        )
        .await
        .map_err(map_schema_error)?;

    let matches_kind = row.is_some_and(|row| {
        let relkind: String = row.get(0);
        match relation.kind {
            RelationKind::Table => relkind == "r" || relkind == "p",
            RelationKind::View => relkind == "v",
            RelationKind::MaterializedView => relkind == "m",
        }
    });

    if !matches_kind {
        return Err(AppError::new(
            ErrorCode::SchemaFailed,
            format!("Relation '{}.{}' no longer exists.", schema, relation.name),
        ));
    }
    Ok(())
}

fn map_schema_error(error: tokio_postgres::Error) -> AppError {
    if let Some(db_error) = error.as_db_error() {
        let mut app_error = AppError::new(ErrorCode::SchemaFailed, db_error.message());
        app_error.sql_state = Some(db_error.code().code().to_owned());
        app_error.detail = db_error.detail().map(ToOwned::to_owned);
        app_error.hint = db_error.hint().map(ToOwned::to_owned);
        app_error.position = db_error.position().map(|position| match position {
            tokio_postgres::error::ErrorPosition::Original(position) => *position,
            tokio_postgres::error::ErrorPosition::Internal { position, .. } => *position,
        });
        app_error
    } else {
        AppError::new(ErrorCode::SchemaFailed, error.to_string())
    }
}

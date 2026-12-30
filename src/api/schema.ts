import type {
  ColumnMeta,
  ConnectionId,
  ForeignKeyMeta,
  NodeId,
  RelationInfo,
  SchemaNode,
} from "../bindings";
import { invokeCommand } from "./invoke";

export function schemaGetRoots(
  connectionId: ConnectionId,
  databaseName: string | null = null,
): Promise<SchemaNode[]> {
  return invokeCommand<SchemaNode[]>("schema_get_roots", { connectionId, databaseName });
}

export function schemaGetChildren(
  connectionId: ConnectionId,
  nodeId: NodeId,
  databaseName: string | null = null,
): Promise<SchemaNode[]> {
  return invokeCommand<SchemaNode[]>("schema_get_children", {
    connectionId,
    databaseName,
    nodeId,
  });
}

export function schemaGetColumns(
  connectionId: ConnectionId,
  nodeId: NodeId,
  databaseName: string | null = null,
): Promise<ColumnMeta[]> {
  return invokeCommand<ColumnMeta[]>("schema_get_columns", {
    connectionId,
    databaseName,
    nodeId,
  });
}

export function schemaGetDdl(
  connectionId: ConnectionId,
  nodeId: NodeId,
  databaseName: string | null = null,
): Promise<string> {
  return invokeCommand<string>("schema_get_ddl", {
    connectionId,
    databaseName,
    nodeId,
  });
}

export function schemaGetRelationInfo(
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
  databaseName: string | null = null,
): Promise<RelationInfo> {
  return invokeCommand<RelationInfo>("schema_get_relation_info", {
    connectionId,
    databaseName,
    schema,
    name,
  });
}

export function schemaGetForeignKeys(
  connectionId: ConnectionId,
  schema: string | null,
  table: string,
  databaseName: string | null = null,
): Promise<ForeignKeyMeta[]> {
  return invokeCommand<ForeignKeyMeta[]>("schema_get_foreign_keys", {
    connectionId,
    databaseName,
    schema,
    table,
  });
}

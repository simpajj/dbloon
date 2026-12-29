import type {
  ColumnMeta,
  ConnectionId,
  NodeId,
  RelationInfo,
  SchemaNode,
} from "../bindings";
import { invokeCommand } from "./invoke";

export function schemaGetRoots(connectionId: ConnectionId): Promise<SchemaNode[]> {
  return invokeCommand<SchemaNode[]>("schema_get_roots", { connectionId });
}

export function schemaGetChildren(
  connectionId: ConnectionId,
  nodeId: NodeId,
): Promise<SchemaNode[]> {
  return invokeCommand<SchemaNode[]>("schema_get_children", { connectionId, nodeId });
}

export function schemaGetColumns(
  connectionId: ConnectionId,
  nodeId: NodeId,
): Promise<ColumnMeta[]> {
  return invokeCommand<ColumnMeta[]>("schema_get_columns", { connectionId, nodeId });
}

export function schemaGetRelationInfo(
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
): Promise<RelationInfo> {
  return invokeCommand<RelationInfo>("schema_get_relation_info", {
    connectionId,
    schema,
    name,
  });
}

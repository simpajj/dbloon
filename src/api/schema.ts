import type {
  ColumnMeta,
  ConnectionId,
  NodeId,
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

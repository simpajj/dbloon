import type {
  ConnectionConfig,
  ConnectionId,
  ConnectionInfo,
  ConnectionTestResult,
} from "../bindings";
import { invokeCommand } from "./invoke";

export function listConnections(): Promise<ConnectionConfig[]> {
  return invokeCommand<ConnectionConfig[]>("list_connections");
}

export function saveConnection(
  config: ConnectionConfig,
  password: string | null,
): Promise<ConnectionConfig> {
  return invokeCommand<ConnectionConfig>("save_connection", { config, password });
}

export function deleteConnection(connectionId: ConnectionId): Promise<void> {
  return invokeCommand<void>("delete_connection", { connectionId });
}

export function testConnection(
  config: ConnectionConfig,
  passwordOverride: string | null,
): Promise<ConnectionTestResult> {
  return invokeCommand<ConnectionTestResult>("test_connection", { config, passwordOverride });
}

export function connect(connectionId: ConnectionId): Promise<ConnectionInfo> {
  return invokeCommand<ConnectionInfo>("connect", { connectionId });
}

export function disconnect(connectionId: ConnectionId): Promise<void> {
  return invokeCommand<void>("disconnect", { connectionId });
}

export function listDatabases(connectionId: ConnectionId): Promise<string[]> {
  return invokeCommand<string[]>("list_databases", { connectionId });
}

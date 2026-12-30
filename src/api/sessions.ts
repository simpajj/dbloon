import type { ConnectionId, PgSessionInfo } from "../bindings";
import { invokeCommand } from "./invoke";

export function listPgSessions(
  connectionId: ConnectionId,
  databaseName: string | null,
): Promise<PgSessionInfo[]> {
  return invokeCommand<PgSessionInfo[]>("pg_list_sessions", {
    connectionId,
    databaseName,
  });
}

export function cancelPgBackend(
  connectionId: ConnectionId,
  pid: number,
): Promise<boolean> {
  return invokeCommand<boolean>("pg_cancel_backend", { connectionId, pid });
}

export function terminatePgBackend(
  connectionId: ConnectionId,
  pid: number,
): Promise<boolean> {
  return invokeCommand<boolean>("pg_terminate_backend", { connectionId, pid });
}

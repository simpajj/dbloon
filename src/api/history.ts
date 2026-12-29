import type { ConnectionId, QueryHistoryEntry } from "../bindings";
import { invokeCommand } from "./invoke";

export type HistoryListOptions = {
  search?: string | null;
  connectionId?: ConnectionId | null;
  limit?: number | null;
};

export function historyList(
  options: HistoryListOptions = {},
): Promise<QueryHistoryEntry[]> {
  const search = options.search?.trim() || null;
  return invokeCommand<QueryHistoryEntry[]>("history_list", {
    search,
    connectionId: options.connectionId ?? null,
    limit: options.limit ?? null,
  });
}

export function historyDelete(id: number): Promise<boolean> {
  return invokeCommand<boolean>("history_delete", { id });
}

export function historyClear(connectionId: ConnectionId | null = null): Promise<number> {
  return invokeCommand<number>("history_clear", { connectionId });
}

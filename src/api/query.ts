import { Channel } from "@tauri-apps/api/core";
import type { QueryEvent, QueryId, QueryRequest } from "../bindings";
import { invokeCommand } from "./invoke";

/**
 * Executes one SQL statement and forwards streamed QueryEvents to `onEvent`.
 *
 * The Channel is created per execution and kept alive until the invoke settles
 * (including pre-acceptance rejections, which are rethrown as AppError). The
 * backend emits exactly one terminal event (`finished` or `failed`) after
 * acceptance, and resolves the invoke after sending it.
 */
export async function queryExecute(
  request: QueryRequest,
  onEvent: (event: QueryEvent) => void,
): Promise<void> {
  const channel = new Channel<QueryEvent>();
  channel.onmessage = (event) => {
    onEvent(event);
  };
  await invokeCommand<void>("query_execute", { request, onEvent: channel });
}

export function queryCancel(queryId: QueryId): Promise<boolean> {
  return invokeCommand<boolean>("query_cancel", { queryId });
}

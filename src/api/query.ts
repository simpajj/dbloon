import { Channel } from "@tauri-apps/api/core";
import type { QueryEvent, QueryId, QueryRequest } from "../bindings";
import { createAppError, invokeCommand } from "./invoke";

/**
 * Tauri delivers `Channel` messages through the webview event loop, so a fast
 * query's `finished`/`failed` event can land a few ticks after the
 * `query_execute` invoke promise resolves. Wait this long for the terminal
 * event before treating the run as incomplete.
 */
const TERMINAL_EVENT_GRACE_MS = 1_000;

function isTerminalEvent(event: QueryEvent): boolean {
  return event.type === "finished" || event.type === "failed";
}

/**
 * Executes one SQL statement and forwards streamed QueryEvents to `onEvent`.
 *
 * The Channel is created per execution and kept alive until the invoke settles
 * (including pre-acceptance rejections, which are rethrown as AppError). After
 * `query_execute` resolves, this waits for the terminal event to be delivered
 * to the channel before resolving; a pre-acceptance rejection still rejects
 * immediately.
 */
export async function queryExecute(
  request: QueryRequest,
  onEvent: (event: QueryEvent) => void,
): Promise<void> {
  const channel = new Channel<QueryEvent>();
  let terminalReceived = false;
  let resolveTerminal: (() => void) | null = null;
  const terminalPromise = new Promise<void>((resolve) => {
    resolveTerminal = resolve;
  });

  channel.onmessage = (event) => {
    if (isTerminalEvent(event)) {
      terminalReceived = true;
      const resolve = resolveTerminal;
      resolveTerminal = null;
      resolve?.();
    }
    onEvent(event);
  };

  await invokeCommand<void>("query_execute", { request, onEvent: channel });

  if (terminalReceived) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        createAppError(
          "internal",
          "Query ended without a terminal event.",
        ),
      );
    }, TERMINAL_EVENT_GRACE_MS);
    terminalPromise.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
}

export function queryCancel(queryId: QueryId): Promise<boolean> {
  return invokeCommand<boolean>("query_cancel", { queryId });
}

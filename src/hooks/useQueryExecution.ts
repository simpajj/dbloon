import { useCallback } from "react";
import type { AppError } from "../bindings";
import { createAppError, normalizeAppError } from "../api/invoke";
import { queryCancel, queryExecute } from "../api/query";
import { useConnectionsStore } from "../stores/connections";
import { useQueriesStore } from "../stores/queries";

export function useQueryExecution(): {
  execute: (tabId: string, sql: string) => Promise<void>;
  cancel: (tabId: string) => Promise<void>;
} {
  const execute = useCallback(async (tabId: string, sql: string) => {
    const trimmed = sql.trim();
    const queries = useQueriesStore.getState();
    const tab = queries.tabs.find((item) => item.id === tabId);
    if (!tab) return;

    if (!trimmed) {
      queries.setTabError(tabId, createAppError("invalidRequest", "Nothing to execute."));
      return;
    }
    if (tab.running) return;

    const connections = useConnectionsStore.getState();
    const connectionId = tab.connectionId ?? connections.activeConnectionId;
    if (!connectionId) {
      queries.setTabError(
        tabId,
        createAppError("invalidRequest", "No connection selected. Save and connect to a database first."),
      );
      return;
    }
    if (!connections.sessions[connectionId]) {
      const config = connections.configs.find((item) => item.id === connectionId);
      const name = config?.name ? `“${config.name}”` : "The selected connection";
      queries.setTabError(
        tabId,
        createAppError("connectionNotFound", `${name} is not connected. Click Connect in the sidebar first.`),
      );
      return;
    }
    if (tab.connectionId !== connectionId) {
      queries.setTabConnection(tabId, connectionId);
    }

    const started = useQueriesStore.getState().beginQuery(tabId, trimmed);
    if (!started) return;

    let terminalReceived = false;

    try {
      await queryExecute(started.request, (event) => {
        if (event.type === "finished" || event.type === "failed") {
          terminalReceived = true;
        }
        if (event.type === "failed") {
          const normalized: AppError = normalizeAppError(event.error);
          useQueriesStore.getState().applyEvent(tabId, { ...event, error: normalized });
        } else {
          useQueriesStore.getState().applyEvent(tabId, event);
        }
      });
      if (!terminalReceived) {
        useQueriesStore
          .getState()
          .failQueryStart(
            tabId,
            started.queryId,
            createAppError("internal", "Query ended without a terminal event."),
          );
      }
    } catch (error) {
      const appError = normalizeAppError(error);
      useQueriesStore.getState().failQueryStart(tabId, started.queryId, appError);
    }
  }, []);

  const cancel = useCallback(async (tabId: string) => {
    const state = useQueriesStore.getState();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (!tab || !tab.running || !tab.queryId) return;
    state.setCanceling(tabId, true);
    try {
      const found = await queryCancel(tab.queryId);
      if (!found) {
        useQueriesStore.getState().setCanceling(tabId, false);
      }
    } catch {
      useQueriesStore.getState().setCanceling(tabId, false);
    }
  }, []);

  return { execute, cancel };
}

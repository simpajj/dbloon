import { useCallback } from "react";
import type {
  AppError,
  CellValue,
  ColumnMeta,
  DbDriver,
  QueryParam,
  QueryStats,
} from "../bindings";
import { createAppError, normalizeAppError } from "../api/invoke";
import { queryCancel, queryExecute } from "../api/query";
import { useConnectionsStore } from "../stores/connections";
import { useQueriesStore } from "../stores/queries";
import { useReadOnlyGuardStore } from "../stores/readOnlyGuard";
import { detectParameters } from "../utils/params";
import { waitForSchemaOperations } from "../stores/schemaTree";
import { configuredDatabaseName } from "../utils/databaseSelection";
import { buildExplainSql, parseExplainResult } from "../utils/explain";
import {
  isConnectionReadOnly,
  requiresReadOnlyConfirmation,
} from "../utils/readOnlyGuard";

async function confirmReadOnlyStatementIfNeeded(params: {
  tabId: string;
  connectionId: string;
  sql: string;
}): Promise<boolean> {
  const connections = useConnectionsStore.getState();
  const config = connections.configs.find((item) => item.id === params.connectionId);
  const session = connections.sessions[params.connectionId];
  if (
    !requiresReadOnlyConfirmation(
      isConnectionReadOnly(config, session),
      params.sql,
    )
  ) {
    return true;
  }
  const confirmed = await useReadOnlyGuardStore.getState().requestConfirmation({
    sql: params.sql,
    connectionName: config?.name?.trim() || "",
    environment: config?.environment ?? "none",
  });
  if (!confirmed) return false;
  const currentTab = useQueriesStore
    .getState()
    .tabs.find((item) => item.id === params.tabId);
  return !!currentTab && !currentTab.running;
}

export async function runQueryExecute(
  tabId: string,
  sql: string,
  options: { preserveQuickFilter?: boolean; params?: QueryParam[] } = {},
): Promise<void> {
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
  if (options.params === undefined) {
    const placeholders = detectParameters(trimmed);
    if (placeholders.length > 0) {
      queries.openParameterPrompt(tabId, {
        sql: trimmed,
        placeholders,
        preserveQuickFilter: options.preserveQuickFilter ?? false,
      });
      return;
    }
  }
  if (
    !(await confirmReadOnlyStatementIfNeeded({
      tabId,
      connectionId,
      sql: trimmed,
    }))
  ) {
    return;
  }
  if (tab.connectionId !== connectionId) {
    const config = connections.configs.find((item) => item.id === connectionId);
    const databaseName =
      config?.driver === "sqlite" ? "main" : (config?.database ?? null);
    queries.setTabConnection(tabId, connectionId, databaseName);
  }

  if (!options.preserveQuickFilter) {
    useQueriesStore.getState().clearQuickFilter(tabId);
  }
  const started = useQueriesStore
    .getState()
    .beginQuery(tabId, trimmed, options.params ?? null);
  if (!started) return;

  const waitConfig = useConnectionsStore
    .getState()
    .configs.find((item) => item.id === connectionId);
  const waitDatabase =
    started.request.databaseName ?? configuredDatabaseName(waitConfig);
  await waitForSchemaOperations(connectionId, waitDatabase);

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
}

export async function runQueryExplain(tabId: string, sql: string): Promise<void> {
  const trimmed = sql.trim();
  const queries = useQueriesStore.getState();
  const tab = queries.tabs.find((item) => item.id === tabId);
  if (!tab) return;

  if (!trimmed) {
    queries.setTabError(tabId, createAppError("invalidRequest", "Nothing to explain."));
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
    const config = connections.configs.find((item) => item.id === connectionId);
    const databaseName =
      config?.driver === "sqlite" ? "main" : (config?.database ?? null);
    queries.setTabConnection(tabId, connectionId, databaseName);
  }

  const config = connections.configs.find((item) => item.id === connectionId);
  const driver: DbDriver = config?.driver ?? "postgres";
  const analyze = driver === "postgres" ? tab.explainAnalyze : false;
  if (
    analyze &&
    !(await confirmReadOnlyStatementIfNeeded({
      tabId,
      connectionId,
      sql: trimmed,
    }))
  ) {
    return;
  }
  const explainSql = buildExplainSql(driver, trimmed, analyze);
  const started = useQueriesStore.getState().beginExplain(tabId, explainSql);
  if (!started) return;

  const waitDatabase =
    started.request.databaseName ?? configuredDatabaseName(config);
  await waitForSchemaOperations(connectionId, waitDatabase);

  const collected: {
    terminalReceived: boolean;
    failed: AppError | null;
    stats: QueryStats | null;
    columns: ColumnMeta[];
    rows: CellValue[][];
  } = {
    terminalReceived: false,
    failed: null,
    stats: null,
    columns: [],
    rows: [],
  };

  try {
    await queryExecute(started.request, (event) => {
      switch (event.type) {
        case "started":
          collected.columns = event.columns;
          break;
        case "batch":
          for (const row of event.batch.rows) collected.rows.push(row);
          break;
        case "finished":
          collected.terminalReceived = true;
          collected.stats = event.stats;
          break;
        case "failed":
          collected.terminalReceived = true;
          collected.failed = normalizeAppError(event.error);
          break;
      }
    });
    if (collected.failed) {
      useQueriesStore.getState().failQueryStart(tabId, started.queryId, collected.failed);
      return;
    }
    if (!collected.terminalReceived) {
      useQueriesStore
        .getState()
        .failQueryStart(
          tabId,
          started.queryId,
          createAppError("internal", "Query ended without a terminal event."),
        );
      return;
    }
    const plan = parseExplainResult({
      driver,
      sourceSql: trimmed,
      explainSql,
      analyze,
      columns: collected.columns,
      rows: collected.rows,
      durationMs: collected.stats?.durationMs ?? null,
      canceled: collected.stats?.canceled ?? false,
    });
    useQueriesStore.getState().completeExplain(tabId, started.queryId, plan);
  } catch (error) {
    const appError = normalizeAppError(error);
    useQueriesStore.getState().failQueryStart(tabId, started.queryId, appError);
  }
}

export function useQueryExecution(): {
  execute: (tabId: string, sql: string) => Promise<void>;
  explain: (tabId: string, sql: string) => Promise<void>;
  cancel: (tabId: string) => Promise<void>;
} {
  const execute = useCallback(
    (tabId: string, sql: string) => runQueryExecute(tabId, sql),
    [],
  );
  const explain = useCallback(
    (tabId: string, sql: string) => runQueryExplain(tabId, sql),
    [],
  );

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

  return { execute, explain, cancel };
}

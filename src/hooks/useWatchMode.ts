import { useEffect } from "react";
import type {
  AppError,
  CellValue,
  ColumnMeta,
  DbDriver,
  QueryRequest,
  QueryStats,
} from "../bindings";
import { createAppError, normalizeAppError } from "../api/invoke";
import { queryExecute } from "../api/query";
import { useConnectionsStore } from "../stores/connections";
import {
  useQueriesStore,
  watchBlockedReason,
} from "../stores/queries";
import { getRelationInfo } from "../stores/schemaTree";
import type { QueryTab } from "../types/ui";
import {
  analyzeSelectForEditing,
  mapResultColumnsToTable,
} from "../utils/editability";
import { generateUuidV4 } from "../utils/uuid";

/** Highlight CSS animation lasts ~1.2s; state is cleared just after it ends. */
const WATCH_HIGHLIGHT_CLEAR_MS = 1_250;

type SnapshotSuccess = {
  kind: "success";
  queryId: string;
  columns: ColumnMeta[];
  rows: CellValue[][];
  stats: QueryStats;
};

type SnapshotFailure = {
  kind: "failed";
  error: AppError;
};

type WatchSnapshot = SnapshotSuccess | SnapshotFailure;

async function fetchWatchSnapshot(
  tab: QueryTab,
  sql: string,
  connectionId: string,
): Promise<WatchSnapshot> {
  const queryId = generateUuidV4();
  const request: QueryRequest = {
    queryId,
    connectionId,
    databaseName: tab.databaseName,
    sql,
    rowCap: null,
    params: tab.lastQueryParams,
    recordHistory: false,
  };

  let columns: ColumnMeta[] = [];
  const rows: CellValue[][] = [];
  let stats: QueryStats | null = null;
  let failure: AppError | null = null;
  let terminalReceived = false;

  try {
    await queryExecute(request, (event) => {
      switch (event.type) {
        case "started":
          columns = event.columns;
          break;
        case "batch":
          for (const row of event.batch.rows) rows.push(row);
          break;
        case "finished":
          terminalReceived = true;
          stats = event.stats;
          break;
        case "failed":
          terminalReceived = true;
          failure = normalizeAppError(event.error);
          break;
      }
    });
  } catch (error) {
    failure = normalizeAppError(error);
  }

  if (failure) return { kind: "failed", error: failure };
  if (!terminalReceived || !stats) {
    return {
      kind: "failed",
      error: createAppError(
        "internal",
        "Watch query ended without a terminal event.",
      ),
    };
  }
  return { kind: "success", queryId, columns, rows, stats };
}

async function resolveWatchPkIndices(params: {
  sql: string;
  columns: ColumnMeta[];
  connectionId: string;
  databaseName: string | null;
}): Promise<number[] | null> {
  const analysis = analyzeSelectForEditing(params.sql);
  if (!analysis.ok) return null;
  const config = useConnectionsStore
    .getState()
    .configs.find((item) => item.id === params.connectionId);
  const driver: DbDriver = config?.driver ?? "postgres";
  try {
    const relation = await getRelationInfo(
      params.connectionId,
      analysis.select.schema,
      analysis.select.table,
      params.databaseName,
    );
    const pkColumns = relation.columns
      .filter((column) => column.primaryKey)
      .map((column) => column.name);
    if (pkColumns.length === 0) return null;
    const mapping = mapResultColumnsToTable(
      analysis.select,
      params.columns,
      relation,
      driver,
    );
    if (!mapping.ok) return null;
    const indices: number[] = [];
    for (const pkColumn of pkColumns) {
      const index = mapping.sourceColumns.indexOf(pkColumn);
      if (index < 0) return null;
      indices.push(index);
    }
    return indices;
  } catch {
    return null;
  }
}

/**
 * Runs per-tab Watch mode timers:
 * - one in-flight refresh per tab/connection (skips quietly when busy)
 * - automatic pause on query error or disconnected connection
 * - clears transient row/cell highlights after their CSS animation
 * - stops all timers on tab close, connection disconnect, or unmount
 */
export function useWatchMode(): void {
  useEffect(() => {
    let disposed = false;
    const timers = new Map<string, { handle: number; delay: number }>();
    const inFlight = new Set<string>();
    const highlightTimers = new Map<string, number>();

    const clearTimer = (tabId: string) => {
      const existing = timers.get(tabId);
      if (existing) {
        window.clearTimeout(existing.handle);
        timers.delete(tabId);
      }
    };

    const schedule = (tabId: string, delay: number) => {
      clearTimer(tabId);
      const handle = window.setTimeout(() => {
        timers.delete(tabId);
        void tick(tabId);
      }, delay);
      timers.set(tabId, { handle, delay });
    };

    const scheduleHighlightClear = (tabId: string, generation: number) => {
      const existing = highlightTimers.get(tabId);
      if (existing !== undefined) window.clearTimeout(existing);
      const handle = window.setTimeout(() => {
        highlightTimers.delete(tabId);
        if (!disposed) {
          useQueriesStore.getState().clearWatchHighlights(tabId, generation);
        }
      }, WATCH_HIGHLIGHT_CLEAR_MS);
      highlightTimers.set(tabId, handle);
    };

    const tick = async (tabId: string) => {
      if (disposed || inFlight.has(tabId)) return;
      const state = useQueriesStore.getState();
      const tab = state.tabs.find((item) => item.id === tabId);
      if (!tab || !tab.watch.enabled || tab.watch.pausedReason) return;

      const blocked = watchBlockedReason(tab);
      if (blocked) {
        state.pauseWatch(tabId, blocked);
        return;
      }
      const connectionId = tab.connectionId;
      if (!connectionId) {
        state.pauseWatch(tabId, "No connection selected.");
        return;
      }
      const sessions = useConnectionsStore.getState().sessions;
      if (!sessions[connectionId]) {
        state.pauseWatch(tabId, "Connection is not connected.");
        return;
      }

      // Never overlap: skip this tick quietly if any query on the connection is
      // already in flight. The next tick is scheduled after this attempt.
      const connectionRunning = state.tabs.some(
        (item) => item.connectionId === connectionId && item.running,
      );
      if (tab.running || connectionRunning) {
        schedule(tabId, tab.watch.intervalMs);
        return;
      }
      if (tab.exportState?.running) {
        schedule(tabId, tab.watch.intervalMs);
        return;
      }

      const sql = tab.lastExecutedSql;
      if (!sql) return;
      const baseResultVersion = tab.resultVersion;
      inFlight.add(tabId);
      try {
        const snapshot = await fetchWatchSnapshot(tab, sql, connectionId);
        if (disposed) return;

        if (snapshot.kind === "failed") {
          if (snapshot.error.code === "connectionBusy") {
            // Connection is busy with another operation: skip quietly.
            return;
          }
          const current = useQueriesStore
            .getState()
            .tabs.find((item) => item.id === tabId);
          if (!current || !current.watch.enabled) return;
          useQueriesStore.getState().pauseWatch(tabId, snapshot.error.message);
          return;
        }

        const current = useQueriesStore
          .getState()
          .tabs.find((item) => item.id === tabId);
        if (
          !current ||
          !current.watch.enabled ||
          current.watch.pausedReason ||
          current.connectionId !== connectionId ||
          current.lastExecutedSql !== sql ||
          current.resultVersion !== baseResultVersion ||
          current.running
        ) {
          return;
        }

        const pkIndices = await resolveWatchPkIndices({
          sql,
          columns: snapshot.columns,
          connectionId,
          databaseName: current.databaseName,
        });
        if (disposed) return;

        const latest = useQueriesStore
          .getState()
          .tabs.find((item) => item.id === tabId);
        if (
          !latest ||
          !latest.watch.enabled ||
          latest.watch.pausedReason ||
          latest.connectionId !== connectionId ||
          latest.lastExecutedSql !== sql ||
          latest.resultVersion !== baseResultVersion ||
          latest.running
        ) {
          return;
        }

        const highlights = useQueriesStore.getState().applyWatchResult(tabId, {
          columns: snapshot.columns,
          rows: snapshot.rows,
          stats: snapshot.stats,
          baseResultVersion,
          pkIndices,
          queryId: snapshot.queryId,
          completedAt: Date.now(),
        });
        if (highlights) {
          scheduleHighlightClear(tabId, highlights.generation);
        }
      } finally {
        inFlight.delete(tabId);
        if (!disposed) {
          const latest = useQueriesStore
            .getState()
            .tabs.find((item) => item.id === tabId);
          if (latest && latest.watch.enabled && !latest.watch.pausedReason) {
            schedule(tabId, latest.watch.intervalMs);
          } else {
            clearTimer(tabId);
          }
        }
      }
    };

    const pauseDisconnectedWatches = () => {
      if (disposed) return;
      const sessions = useConnectionsStore.getState().sessions;
      const queries = useQueriesStore.getState();
      for (const tab of queries.tabs) {
        if (!tab.watch.enabled || tab.watch.pausedReason) continue;
        if (!tab.connectionId || !sessions[tab.connectionId]) {
          queries.pauseWatch(tab.id, "Connection is not connected.");
        }
      }
    };

    const syncTimers = () => {
      if (disposed) return;
      const tabs = useQueriesStore.getState().tabs;
      const watchedTabs = new Set<string>();
      for (const tab of tabs) {
        if (!tab.watch.enabled || tab.watch.pausedReason) continue;
        watchedTabs.add(tab.id);
        if (inFlight.has(tab.id)) {
          clearTimer(tab.id);
          continue;
        }
        const existing = timers.get(tab.id);
        if (!existing) {
          schedule(tab.id, tab.watch.intervalMs);
        } else if (existing.delay !== tab.watch.intervalMs) {
          schedule(tab.id, tab.watch.intervalMs);
        }
      }
      for (const tabId of Array.from(timers.keys())) {
        if (!watchedTabs.has(tabId)) clearTimer(tabId);
      }
      for (const [tabId, handle] of Array.from(highlightTimers.entries())) {
        if (!tabs.some((tab) => tab.id === tabId)) {
          window.clearTimeout(handle);
          highlightTimers.delete(tabId);
        }
      }
    };

    const unsubscribeQueries = useQueriesStore.subscribe(syncTimers);
    const unsubscribeConnections = useConnectionsStore.subscribe(() => {
      pauseDisconnectedWatches();
      syncTimers();
    });
    syncTimers();
    pauseDisconnectedWatches();

    return () => {
      disposed = true;
      unsubscribeQueries();
      unsubscribeConnections();
      for (const entry of timers.values()) {
        window.clearTimeout(entry.handle);
      }
      timers.clear();
      for (const handle of highlightTimers.values()) {
        window.clearTimeout(handle);
      }
      highlightTimers.clear();
    };
  }, []);
}

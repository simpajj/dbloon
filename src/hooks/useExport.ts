import { useCallback } from "react";
import type { ExportFormat } from "../bindings";
import { chooseExportDestination, queryExport } from "../api/export";
import { normalizeAppError } from "../api/invoke";
import { queryCancel } from "../api/query";
import { useQueriesStore } from "../stores/queries";
import { generateUuidV4 } from "../utils/uuid";

export async function runQueryExport(
  tabId: string,
  format: ExportFormat,
): Promise<void> {
  const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
  if (!tab || !tab.connectionId || !tab.lastExecutedSql) return;
  if (tab.exportState?.running) return;

  let destinationPath: string | null;
  try {
    destinationPath = await chooseExportDestination(format);
  } catch (error) {
    useQueriesStore
      .getState()
      .reportExportError(tabId, format, normalizeAppError(error));
    return;
  }
  if (!destinationPath) return;

  const queryId = generateUuidV4();
  const connectionId = tab.connectionId;
  const databaseName = tab.databaseName;
  const sql = tab.lastExecutedSql;
  useQueriesStore.getState().beginExport(tabId, {
    queryId,
    format,
    destinationPath,
  });

  try {
    const result = await queryExport({
      connectionId,
      databaseName,
      sql,
      format,
      destinationPath,
      queryId,
    });
    useQueriesStore.getState().completeExport(tabId, queryId, result);
  } catch (error) {
    useQueriesStore.getState().failExport(tabId, queryId, normalizeAppError(error));
  }
}

export async function cancelQueryExport(tabId: string): Promise<void> {
  const state = useQueriesStore.getState();
  const tab = state.tabs.find((item) => item.id === tabId);
  const job = tab?.exportState;
  if (!job || !job.running || !job.queryId) return;
  state.setExportCanceling(tabId, true);
  try {
    const found = await queryCancel(job.queryId);
    if (!found) {
      const current = useQueriesStore
        .getState()
        .tabs.find((item) => item.id === tabId);
      if (
        current?.exportState?.queryId === job.queryId &&
        current.exportState.running
      ) {
        useQueriesStore.getState().setExportCanceling(tabId, false);
      }
    }
  } catch {
    useQueriesStore.getState().setExportCanceling(tabId, false);
  }
}

export function useExport(): {
  runExport: (tabId: string, format: ExportFormat) => Promise<void>;
  cancelExport: (tabId: string) => Promise<void>;
} {
  const runExport = useCallback(
    (tabId: string, format: ExportFormat) => runQueryExport(tabId, format),
    [],
  );
  const cancelExport = useCallback(
    (tabId: string) => cancelQueryExport(tabId),
    [],
  );
  return { runExport, cancelExport };
}

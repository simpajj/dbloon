import type { ConnectionId, ExportFormat } from "../bindings";
import { queryExport } from "../api/export";
import { normalizeAppError } from "../api/invoke";
import { queryCancel } from "../api/query";
import { useTableExportsStore } from "../stores/tableExports";
import { generateUuidV4 } from "../utils/uuid";

export type RunTableExportArgs = {
  connectionId: ConnectionId;
  databaseName?: string | null;
  tableName: string;
  format: ExportFormat;
  sql: string;
  destinationPath: string;
};

/**
 * Starts a full-table streaming export and tracks its lifecycle in the table
 * exports store. Never throws; failures surface as structured toast state.
 */
export async function runTableExport(args: RunTableExportArgs): Promise<void> {
  const queryId = generateUuidV4();
  useTableExportsStore.getState().begin({
    queryId,
    connectionId: args.connectionId,
    tableName: args.tableName,
    format: args.format,
    destinationPath: args.destinationPath,
    sql: args.sql,
  });

  try {
    const result = await queryExport({
      connectionId: args.connectionId,
      databaseName: args.databaseName ?? null,
      sql: args.sql,
      format: args.format,
      destinationPath: args.destinationPath,
      queryId,
    });
    useTableExportsStore.getState().complete(queryId, result);
  } catch (error) {
    useTableExportsStore.getState().fail(queryId, normalizeAppError(error));
  }
}

export async function cancelTableExport(queryId: string): Promise<void> {
  const job = useTableExportsStore
    .getState()
    .jobs.find((item) => item.queryId === queryId);
  if (!job || job.status !== "running" || job.canceling) return;

  useTableExportsStore.getState().setCanceling(queryId, true);
  try {
    const found = await queryCancel(queryId);
    if (!found) {
      const current = useTableExportsStore
        .getState()
        .jobs.find((item) => item.queryId === queryId);
      if (current?.status === "running") {
        useTableExportsStore.getState().setCanceling(queryId, false);
      }
    }
  } catch {
    useTableExportsStore.getState().setCanceling(queryId, false);
  }
}

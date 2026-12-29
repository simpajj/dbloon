import type { Workbook, WorkbookQuery } from "../bindings";
import { useConnectionsStore } from "../stores/connections";
import { useQueriesStore } from "../stores/queries";
import { selectedSidebarDatabase } from "./databaseSelection";

/**
 * Focuses an already-open tab linked to the workbook query, or opens a new
 * linked tab when none exists. Existing tabs (including unsaved edits) are
 * left untouched.
 */
export function openWorkbookQueryInTab(
  workbook: Workbook,
  query: WorkbookQuery,
): string {
  const queries = useQueriesStore.getState();
  const existing = queries.tabs.find(
    (tab) =>
      tab.workbookId === workbook.id && tab.workbookQueryId === query.id,
  );
  if (existing) {
    queries.setActiveTab(existing.id);
    return existing.id;
  }

  const connections = useConnectionsStore.getState();
  const activeTab = queries.tabs.find((tab) => tab.id === queries.activeTabId);
  const connectionId =
    activeTab?.connectionId ?? connections.activeConnectionId;
  const databaseName =
    activeTab && connectionId && activeTab.connectionId === connectionId
      ? (activeTab.databaseName ?? selectedSidebarDatabase(connectionId))
      : selectedSidebarDatabase(connectionId);
  return queries.createTab(connectionId, query.sql, {
    databaseName,
    customTitle: query.title,
    workbookId: workbook.id,
    workbookQueryId: query.id,
    workbookSavedSql: query.sql,
  });
}

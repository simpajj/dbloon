import { normalizeAppError } from "../api/invoke";
import { useQueriesStore } from "../stores/queries";
import { useWorkbooksStore } from "../stores/workbooks";

/**
 * Saves the current SQL of a workbook-linked tab back to its saved workbook
 * query (used by Cmd+S when there are no staged cell edits).
 */
export async function saveLinkedWorkbookTab(tabId: string): Promise<boolean> {
  const queries = useQueriesStore.getState();
  const tab = queries.tabs.find((item) => item.id === tabId);
  if (!tab || !tab.workbookId || !tab.workbookQueryId) return false;
  try {
    const updated = await useWorkbooksStore
      .getState()
      .updateQuery(tab.workbookQueryId, { sql: tab.sql });
    useQueriesStore
      .getState()
      .markWorkbookSaved(tabId, updated.id, updated.sql);
    return true;
  } catch (error) {
    useQueriesStore.getState().setTabError(tabId, normalizeAppError(error));
    return false;
  }
}

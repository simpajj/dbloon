import { useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { WorkspaceTab } from "../bindings";
import { workspaceLoadTabs, workspaceSaveTabs } from "../api/workspace";
import { useQueriesStore } from "../stores/queries";
import { useWorkbooksStore } from "../stores/workbooks";

const SAVE_DEBOUNCE_MS = 300;

function currentTabsPayload(): WorkspaceTab[] {
  const state = useQueriesStore.getState();
  return state.tabs.map((tab, index) => ({
    id: tab.id,
    title: tab.title,
    customTitle: tab.customTitle,
    sql: tab.sql,
    connectionId: tab.connectionId,
    databaseName: tab.databaseName,
    workbookId: tab.workbookId,
    workbookQueryId: tab.workbookQueryId,
    sortOrder: index,
    isActive: tab.id === state.activeTabId,
    cursorOffset: tab.cursorOffset,
    updatedAt: 0,
  }));
}

function workspaceSignature(): string {
  const state = useQueriesStore.getState();
  return JSON.stringify({
    activeTabId: state.activeTabId,
    tabs: currentTabsPayload(),
  });
}

/**
 * Loads persisted workspace tabs on startup and saves them (debounced) on tab
 * edits/create/close/reorder/switch/database changes, flushing immediately on
 * window close. Result rows are never persisted.
 */
export function useWorkspacePersistence(): void {
  useEffect(() => {
    let disposed = false;
    let ready = false;
    let timer: number | null = null;
    let lastSavedSignature = "";
    let saveInFlight: Promise<void> | null = null;

    const buildPayload = (): WorkspaceTab[] =>
      currentTabsPayload().map((tab) => ({ ...tab, updatedAt: Date.now() }));

    const saveNow = async (): Promise<void> => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (!ready) return;
      const signature = workspaceSignature();
      if (signature === lastSavedSignature) return;
      if (saveInFlight) {
        await saveInFlight.catch(() => undefined);
      }
      const state = useQueriesStore.getState();
      const payload = buildPayload();
      const request = workspaceSaveTabs(payload, state.activeTabId)
        .then(() => {
          lastSavedSignature = signature;
        })
        .catch(() => {
          // Persist next change; avoid crashing the UI on transient storage errors.
        })
        .finally(() => {
          if (saveInFlight === request) saveInFlight = null;
        });
      saveInFlight = request;
      await request;
    };

    const scheduleSave = () => {
      if (!ready || disposed) return;
      const signature = workspaceSignature();
      if (signature === lastSavedSignature) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void saveNow();
      }, SAVE_DEBOUNCE_MS);
    };

    const unsubscribe = useQueriesStore.subscribe(() => {
      if (ready) scheduleSave();
    });

    const onBeforeUnload = () => {
      void saveNow();
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    let unlistenClose: (() => void) | null = null;
    if (isTauri()) {
      void import("@tauri-apps/api/window")
        .then(async ({ getCurrentWindow }) => {
          const currentWindow = getCurrentWindow();
          const unlisten = await currentWindow.onCloseRequested(async (event) => {
            event.preventDefault();
            await saveNow();
            await currentWindow.destroy();
          });
          if (disposed) unlisten();
          else unlistenClose = unlisten;
        })
        .catch(() => {
          // Window hooks are unavailable in browser/unit-test environments.
        });
    }

    void (async () => {
      try {
        const saved = await workspaceLoadTabs();
        if (!disposed && saved.length > 0) {
          useQueriesStore.getState().restoreTabs(saved);
        }
      } catch {
        // Start with a fresh tab if the workspace database cannot be read.
      }
      if (disposed) return;
      ready = true;
      lastSavedSignature = workspaceSignature();
      void useWorkbooksStore.getState().load();
      scheduleSave();
    })();

    return () => {
      disposed = true;
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("beforeunload", onBeforeUnload);
      unlistenClose?.();
      void saveInFlight?.catch(() => undefined);
    };
  }, []);
}

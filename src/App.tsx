import { useCallback, useEffect, useMemo, useState } from "react";
import { ConnectionDialogHost } from "./components/connections/ConnectionDialog";
import { AppShell } from "./components/layout/AppShell";
import { QuickSwitcher } from "./components/common/QuickSwitcher";
import { ReadOnlyConfirmationModalHost } from "./components/common/ReadOnlyConfirmationModal";
import { TableExportToasts } from "./components/schema/TableExportToasts";
import { useQueryExecution } from "./hooks/useQueryExecution";
import { useWatchMode } from "./hooks/useWatchMode";
import { useWorkspacePersistence } from "./hooks/useWorkspacePersistence";
import { useConnectionsStore } from "./stores/connections";
import { useQueriesStore } from "./stores/queries";
import {
  actionForKeyboardEvent,
  createActionGate,
  EXPORT_REQUEST_EVENT,
  FORMAT_REQUEST_EVENT,
  listenForMenuActions,
  QUICK_SWITCHER_REQUEST_EVENT,
  RUN_REQUEST_EVENT,
  TOGGLE_SIDEBAR_EVENT,
  type AppAction,
} from "./utils/appActions";
import { selectedSidebarDatabase } from "./utils/databaseSelection";
import { hasStagedChanges } from "./utils/edits";
import { EXPLAIN_REQUEST_EVENT } from "./utils/explain";
import { saveLinkedWorkbookTab } from "./utils/workbookSave";

export function App() {
  const activeConnectionId = useConnectionsStore((state) => state.activeConnectionId);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const { cancel } = useQueryExecution();
  const actionGate = useMemo(() => createActionGate(), []);
  useWorkspacePersistence();
  useWatchMode();

  useEffect(() => {
    void useConnectionsStore.getState().load();
  }, []);

  useEffect(() => {
    useQueriesStore.getState().syncConnection(activeConnectionId);
  }, [activeConnectionId]);

  const performAction = useCallback(
    (action: AppAction) => {
      const connections = useConnectionsStore.getState();
      const dialogOpen = connections.dialog !== null;
      const queries = useQueriesStore.getState();
      const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);

      switch (action) {
        case "new-tab": {
          if (dialogOpen) return;
          const connectionId = connections.activeConnectionId ?? null;
          queries.createTab(connectionId, "", {
            databaseName: selectedSidebarDatabase(connectionId),
          });
          return;
        }
        case "close-tab":
          if (dialogOpen || !active) return;
          if (active.running) {
            void cancel(active.id);
          }
          queries.closeTab(active.id);
          return;
        case "new-connection":
          if (dialogOpen) return;
          connections.openCreateDialog();
          return;
        case "export-results":
          if (dialogOpen || !active) return;
          window.dispatchEvent(new Event(EXPORT_REQUEST_EVENT));
          return;
        case "run-query":
          if (dialogOpen || !active) return;
          window.dispatchEvent(new Event(RUN_REQUEST_EVENT));
          return;
        case "cancel-query":
          if (active?.running) {
            void cancel(active.id);
          }
          return;
        case "explain-query":
          if (dialogOpen || !active) return;
          window.dispatchEvent(new Event(EXPLAIN_REQUEST_EVENT));
          return;
        case "format-sql":
          if (dialogOpen || !active) return;
          window.dispatchEvent(new Event(FORMAT_REQUEST_EVENT));
          return;
        case "commit-edits":
          if (dialogOpen || !active) return;
          if (hasStagedChanges(active)) {
            queries.setReviewOpen(active.id, true);
          } else if (active.workbookId && active.workbookQueryId) {
            void saveLinkedWorkbookTab(active.id);
          }
          return;
        case "quick-switcher":
          if (dialogOpen) return;
          setQuickSwitcherOpen((open) => !open);
          return;
        case "toggle-sidebar":
          window.dispatchEvent(new Event(TOGGLE_SIDEBAR_EVENT));
          return;
      }
    },
    [cancel],
  );

  const runAction = useCallback(
    (action: AppAction) => {
      if (!actionGate.allow(action)) return;
      performAction(action);
    },
    [actionGate, performAction],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = actionForKeyboardEvent(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      runAction(action);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [runAction]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenForMenuActions(runAction)
      .then((cleanup) => {
        if (disposed) cleanup();
        else unlisten = cleanup;
      })
      .catch(() => {
        // Menu events are unavailable in browser/unit-test environments.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [runAction]);

  useEffect(() => {
    const onQuickSwitcherRequest = () => setQuickSwitcherOpen(true);
    window.addEventListener(QUICK_SWITCHER_REQUEST_EVENT, onQuickSwitcherRequest);
    return () =>
      window.removeEventListener(
        QUICK_SWITCHER_REQUEST_EVENT,
        onQuickSwitcherRequest,
      );
  }, []);

  return (
    <>
      <AppShell />
      <ConnectionDialogHost />
      <ReadOnlyConfirmationModalHost />
      {quickSwitcherOpen ? (
        <QuickSwitcher onClose={() => setQuickSwitcherOpen(false)} />
      ) : null}
      <TableExportToasts />
    </>
  );
}

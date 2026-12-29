import { useEffect, useState } from "react";
import { ConnectionDialogHost } from "./components/connections/ConnectionDialog";
import { AppShell } from "./components/layout/AppShell";
import { QuickSwitcher } from "./components/common/QuickSwitcher";
import { useQueryExecution } from "./hooks/useQueryExecution";
import { useConnectionsStore } from "./stores/connections";
import { useQueriesStore } from "./stores/queries";
import { EXPLAIN_REQUEST_EVENT } from "./utils/explain";

export function App() {
  const activeConnectionId = useConnectionsStore((state) => state.activeConnectionId);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const { cancel } = useQueryExecution();

  useEffect(() => {
    void useConnectionsStore.getState().load();
  }, []);

  useEffect(() => {
    useQueriesStore.getState().syncConnection(activeConnectionId);
  }, [activeConnectionId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();

      if (event.shiftKey) {
        if (key !== "e") return;
        if (useConnectionsStore.getState().dialog) return;
        event.preventDefault();
        event.stopPropagation();
        window.dispatchEvent(new Event(EXPLAIN_REQUEST_EVENT));
        return;
      }

      if (key === "k") {
        if (useConnectionsStore.getState().dialog) return;
        event.preventDefault();
        event.stopPropagation();
        setQuickSwitcherOpen((open) => !open);
        return;
      }

      if (key === "t") {
        if (useConnectionsStore.getState().dialog) return;
        event.preventDefault();
        event.stopPropagation();
        const connectionId = useConnectionsStore.getState().activeConnectionId;
        useQueriesStore.getState().createTab(connectionId ?? null);
      } else if (key === "w") {
        if (useConnectionsStore.getState().dialog) return;
        event.preventDefault();
        event.stopPropagation();
        const queries = useQueriesStore.getState();
        const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);
        if (!active) return;
        if (active.running) {
          void cancel(active.id);
        }
        queries.closeTab(active.id);
      } else if (key === ".") {
        event.preventDefault();
        event.stopPropagation();
        const queries = useQueriesStore.getState();
        const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);
        if (active?.running) {
          void cancel(active.id);
        }
      } else if (key === "s") {
        if (useConnectionsStore.getState().dialog) return;
        const queries = useQueriesStore.getState();
        const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);
        if (!active) return;
        if (Object.keys(active.edits).length > 0) {
          event.preventDefault();
          event.stopPropagation();
          queries.setReviewOpen(active.id, true);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancel]);

  return (
    <>
      <AppShell />
      <ConnectionDialogHost />
      {quickSwitcherOpen ? (
        <QuickSwitcher onClose={() => setQuickSwitcherOpen(false)} />
      ) : null}
    </>
  );
}

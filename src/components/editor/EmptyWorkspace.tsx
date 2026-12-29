import { Icon } from "../common/Icons";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import { QUICK_SWITCHER_REQUEST_EVENT } from "../../utils/appActions";

function defaultDatabaseForConnection(connectionId: string | null): string | null {
  if (!connectionId) return null;
  const config = useConnectionsStore
    .getState()
    .configs.find((item) => item.id === connectionId);
  if (!config) return null;
  return config.driver === "sqlite" ? "main" : config.database;
}

export function EmptyWorkspace() {
  const handleNewQuery = () => {
    const connections = useConnectionsStore.getState();
    const connectionId = connections.activeConnectionId;
    useQueriesStore.getState().createTab(connectionId, "", {
      databaseName: defaultDatabaseForConnection(connectionId),
    });
  };

  const handleQuickSwitcher = () => {
    window.dispatchEvent(new Event(QUICK_SWITCHER_REQUEST_EVENT));
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center bg-bg px-6">
      <div className="flex max-w-[340px] flex-col items-center text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-[11px] border border-border bg-panel text-muted shadow-[var(--shadow)]">
          <Icon name="edit" size={20} />
        </div>
        <h2 className="mt-4 text-[14px] font-semibold tracking-[-0.01em] text-fg">
          No open tabs
        </h2>
        <p className="mt-1 text-[11px] text-muted">
          Start a new query or jump to a table, connection, history entry, or
          saved workbook query.
        </p>
        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            className="btn btn-primary h-[28px] px-3 text-[11.5px]"
            onClick={handleNewQuery}
          >
            <span>New Query</span>
            <kbd className="ml-1 font-mono text-[9.5px] opacity-70">⌘T</kbd>
          </button>
          <button
            type="button"
            className="btn h-[28px] px-3 text-[11.5px]"
            onClick={handleQuickSwitcher}
          >
            <Icon name="search" size={11} />
            <span>Quick Switcher</span>
            <kbd className="ml-1 font-mono text-[9.5px] text-faint">⌘K</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}

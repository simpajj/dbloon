import { useEffect, useState } from "react";
import type { AppError, ConnectionConfig, ConnectionTestResult } from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";
import { SchemaTree } from "../schema/SchemaTree";
import { WorkbooksPanel } from "../workbooks/WorkbooksPanel";
import { useQueryExecution } from "../../hooks/useQueryExecution";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import { useSchemaTreeStore } from "../../stores/schemaTree";
import type { SchemaTreeNode } from "../../types/ui";
import { quoteIdentifier } from "../../utils/sql";

export function Sidebar() {
  const configs = useConnectionsStore((state) => state.configs);
  const activeId = useConnectionsStore((state) => state.activeConnectionId);
  const session = useConnectionsStore((state) =>
    activeId ? state.sessions[activeId] : undefined,
  );
  const connecting = useConnectionsStore((state) =>
    activeId ? !!state.connecting[activeId] : false,
  );
  const disconnecting = useConnectionsStore((state) =>
    activeId ? !!state.disconnecting[activeId] : false,
  );
  const loadError = useConnectionsStore((state) => state.loadError);
  const operationError = useConnectionsStore((state) => state.operationError);
  const setActive = useConnectionsStore((state) => state.setActive);
  const openCreateDialog = useConnectionsStore((state) => state.openCreateDialog);
  const openEditDialog = useConnectionsStore((state) => state.openEditDialog);
  const connect = useConnectionsStore((state) => state.connect);
  const disconnect = useConnectionsStore((state) => state.disconnect);
  const remove = useConnectionsStore((state) => state.remove);
  const test = useConnectionsStore((state) => state.test);
  const clearOperationError = useConnectionsStore((state) => state.clearOperationError);

  const { execute } = useQueryExecution();

  const activeConfig = configs.find((config) => config.id === activeId) ?? null;
  const connected = !!session;

  const [sidebarView, setSidebarView] = useState<"schema" | "workbooks">("schema");
  const activeTab = useQueriesStore((state) =>
    state.tabs.find((tab) => tab.id === state.activeTabId),
  );
  const effectiveDatabase = (() => {
    if (!activeConfig) return null;
    if (activeConfig.driver === "sqlite") return "main";
    if (activeTab?.connectionId === activeId && activeTab?.databaseName) {
      return activeTab.databaseName;
    }
    return activeConfig.database;
  })();

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [testError, setTestError] = useState<AppError | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ConnectionConfig | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setTestResult(null);
    setTestError(null);
  }, [activeId]);

  const handleConnect = async () => {
    if (!activeId) return;
    try {
      await connect(activeId);
      useQueriesStore.getState().syncConnection(activeId);
    } catch {
      // operationError is recorded by the store.
    }
  };

  const handleDisconnect = async () => {
    if (!activeId) return;
    try {
      await disconnect(activeId);
      useSchemaTreeStore.getState().clearConnection(activeId);
    } catch {
      // operationError is recorded by the store.
    }
  };

  const handleQuickTest = async () => {
    if (!activeConfig) return;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const result = await test(activeConfig, null);
      setTestResult(result);
    } catch (caught) {
      setTestError(normalizeAppError(caught));
    } finally {
      setTesting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await remove(deleteTarget.id);
      useSchemaTreeStore.getState().clearConnection(deleteTarget.id);
      setDeleteTarget(null);
    } catch (caught) {
      setTestError(normalizeAppError(caught));
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const handleOpenRelation = (node: SchemaTreeNode) => {
    if (!activeId || !connected) return;
    const schema = useSchemaTreeStore.getState();
    const qualified = schema.getQualifiedName(activeId, node.id) ?? quoteIdentifier(node.name);
    const sql = `SELECT * FROM ${qualified} LIMIT 100;`;
    const tabId = useQueriesStore
      .getState()
      .createTab(activeId, sql, { databaseName: effectiveDatabase });
    void execute(tabId, sql);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <div className="flex h-8 min-w-0 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-border px-2.5">
        <span className="min-w-0 flex-1 truncate whitespace-nowrap text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
          Connections
        </span>
        <div className="flex shrink-0 items-center gap-0.5 overflow-hidden">
          <button
            type="button"
            className="btn btn-ghost btn-icon shrink-0"
            title="New connection"
            aria-label="New connection"
            onClick={openCreateDialog}
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon shrink-0"
            title="Edit connection"
            aria-label="Edit connection"
            disabled={!activeConfig}
            onClick={() => activeConfig && openEditDialog(activeConfig)}
          >
            <Icon name="edit" />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon shrink-0"
            title="Test connection"
            aria-label="Test connection"
            disabled={!activeConfig || testing}
            onClick={() => void handleQuickTest()}
          >
            {testing ? <Spinner /> : <Icon name="plug" />}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon shrink-0 hover:text-danger"
            title="Delete connection"
            aria-label="Delete connection"
            disabled={!activeConfig}
            onClick={() => activeConfig && setDeleteTarget(activeConfig)}
          >
            <Icon name="trash" />
          </button>
        </div>
      </div>

      <div className="shrink-0 space-y-1.5 border-b border-border p-2">
        <select
          className="input h-[24px]"
          value={activeId ?? ""}
          onChange={(event) => setActive(event.target.value || null)}
          disabled={configs.length === 0}
          aria-label="Connection"
        >
          {configs.length === 0 ? <option value="">No saved connections</option> : null}
          {configs.map((config) => (
            <option key={config.id} value={config.id}>
              {config.name || "Untitled"} — {config.driver === "postgres" ? "PostgreSQL" : "SQLite"}
            </option>
          ))}
        </select>

        {connected ? (
          <button
            type="button"
            className="btn w-full"
            onClick={() => void handleDisconnect()}
            disabled={disconnecting}
          >
            {disconnecting ? <Spinner /> : <Icon name="unplug" />}
            Disconnect
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary w-full"
            onClick={() => void handleConnect()}
            disabled={!activeConfig || connecting}
          >
            {connecting ? <Spinner className="border-white/40 border-t-white" /> : <Icon name="plug" />}
            {connecting ? "Connecting…" : "Connect"}
          </button>
        )}

        {session ? (
          <div
            className="flex min-w-0 items-center gap-1.5 px-0.5 text-[10px] text-muted"
            title={`${session.serverVersion} · ${session.database}`}
          >
            <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
            <span className="truncate">
              {session.serverVersion} · {session.database}
              {session.readOnly ? " · read-only" : ""}
            </span>
          </div>
        ) : activeConfig ? (
          <div className="px-0.5 text-[10px] text-faint">Not connected</div>
        ) : null}

        {loadError ? (
          <div className="rounded-[5px] border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] text-danger">
            <div className="break-words">{loadError.message}</div>
          </div>
        ) : null}

        {operationError ? (
          <div className="rounded-[5px] border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] text-danger">
            <div className="flex items-start gap-1">
              <span className="min-w-0 flex-1 break-words">{operationError.message}</span>
              <button
                type="button"
                className="shrink-0 text-danger/80 hover:text-danger"
                title="Dismiss"
                onClick={clearOperationError}
              >
                <Icon name="x" size={10} />
              </button>
            </div>
            {operationError.sqlState ? (
              <div className="mt-0.5 font-mono text-[9.5px] opacity-80">
                SQLSTATE {operationError.sqlState}
              </div>
            ) : null}
          </div>
        ) : null}

        {testResult ? (
          <div className="flex items-start gap-1 rounded-[5px] border border-success/40 bg-success/10 p-1.5 text-[10.5px] text-success">
            <Icon name="check" size={11} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {testResult.serverVersion} · {testResult.latencyMs} ms
            </span>
          </div>
        ) : null}

        {testError ? (
          <div className="rounded-[5px] border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] text-danger">
            <div className="break-words">{testError.message}</div>
            {testError.detail ? (
              <div className="mt-0.5 break-words opacity-85">{testError.detail}</div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex h-7 shrink-0 items-center justify-between border-b border-border px-1.5">
        <div
          role="tablist"
          aria-label="Sidebar view"
          className="flex h-[21px] items-center rounded-[5px] border border-border bg-bg p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={sidebarView === "schema"}
            className={`h-full rounded-[3px] px-2 text-[10px] font-medium ${
              sidebarView === "schema"
                ? "bg-[var(--active)] text-fg"
                : "text-muted hover:text-fg"
            }`}
            onClick={() => setSidebarView("schema")}
          >
            Schema
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarView === "workbooks"}
            className={`h-full rounded-[3px] px-2 text-[10px] font-medium ${
              sidebarView === "workbooks"
                ? "bg-[var(--active)] text-fg"
                : "text-muted hover:text-fg"
            }`}
            onClick={() => setSidebarView("workbooks")}
          >
            Workbooks
          </button>
        </div>
        {sidebarView === "schema" && connected && activeConfig ? (
          <span
            className="max-w-[130px] truncate px-1 text-[10px] text-faint"
            title={activeConfig.name}
          >
            {activeConfig.name || "Untitled"}
          </span>
        ) : null}
      </div>

      {sidebarView === "workbooks" ? (
        <WorkbooksPanel />
      ) : activeId ? (
        <SchemaTree
          connectionId={activeId}
          connected={connected}
          databaseName={effectiveDatabase}
          onOpenRelation={handleOpenRelation}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center px-4 text-center text-[11px] text-faint">
          Create a connection to get started.
        </div>
      )}

      {deleteTarget ? (
        <Modal
          title="Delete Connection"
          widthClass="w-[360px]"
          onClose={() => {
            if (!deleting) setDeleteTarget(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmDelete()}
                disabled={deleting}
              >
                {deleting ? <Spinner /> : null}
                Delete
              </button>
            </>
          }
        >
          <p className="text-[12px]">
            Delete <span className="font-semibold">{deleteTarget.name || "this connection"}</span>?
          </p>
          <p className="mt-1 text-[11px] text-muted">
            Its active session will be closed and any saved Keychain password removed. This cannot be
            undone.
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

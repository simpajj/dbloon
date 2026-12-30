import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { AppError, ConnectionConfig, ConnectionTestResult } from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";
import { SchemaTree } from "../schema/SchemaTree";
import { SessionsModal } from "../sessions/SessionsModal";
import { WorkbooksPanel } from "../workbooks/WorkbooksPanel";
import { useDatabases } from "../../hooks/useDatabases";
import { useQueryExecution } from "../../hooks/useQueryExecution";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import { useSchemaTreeStore } from "../../stores/schemaTree";
import type { SchemaTreeNode } from "../../types/ui";
import { configuredDatabaseName } from "../../utils/databaseSelection";
import {
  connectionEnvironment,
  environmentPresentation,
  isAlertEnvironment,
} from "../../utils/environment";
import { quoteIdentifier } from "../../utils/sql";

function isSshTunneled(config: ConnectionConfig): boolean {
  return config.driver === "postgres" && !!config.ssh?.enabled;
}

export function Sidebar() {
  const titlebarOverlay = isTauri();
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
  const selectedDatabaseByConnection = useSchemaTreeStore(
    (state) => state.selectedDatabaseByConnection,
  );
  const selectDatabase = useSchemaTreeStore((state) => state.selectDatabase);

  const [sidebarView, setSidebarView] = useState<"schema" | "workbooks">("schema");
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const configuredDatabase = configuredDatabaseName(activeConfig);
  const selectedDatabase =
    activeConfig?.driver === "postgres"
      ? (activeId
          ? selectedDatabaseByConnection[activeId]
          : undefined) ?? configuredDatabase
      : configuredDatabase;
  const driver = activeConfig?.driver ?? "postgres";
  const {
    databases,
    serverDatabases,
    loading: databasesLoading,
    error: databasesError,
    reload: reloadDatabases,
  } = useDatabases({
    connectionId: activeId,
    driver,
    connected,
    effectiveDatabase: selectedDatabase,
  });

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [testError, setTestError] = useState<AppError | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ConnectionConfig | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [connectionMenuOpen, setConnectionMenuOpen] = useState(false);
  const connectionMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTestResult(null);
    setTestError(null);
  }, [activeId]);

  useEffect(() => {
    if (!connected || activeConfig?.driver !== "postgres") {
      setSessionsOpen(false);
    }
  }, [connected, activeConfig?.driver]);

  useEffect(() => {
    if (!connectionMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (
        connectionMenuRef.current &&
        !connectionMenuRef.current.contains(event.target as Node)
      ) {
        setConnectionMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setConnectionMenuOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [connectionMenuOpen]);

  useEffect(() => {
    if (!activeId || !activeConfig || !connected) return;
    const database = configuredDatabaseName(activeConfig);
    if (!database) return;
    if (selectedDatabaseByConnection[activeId]) return;
    void selectDatabase(activeId, database);
  }, [
    activeId,
    activeConfig,
    connected,
    selectedDatabaseByConnection,
    selectDatabase,
  ]);

  const serverDatabaseSignature = serverDatabases.join("\u0000");
  useEffect(() => {
    if (
      !activeId ||
      !activeConfig ||
      !connected ||
      activeConfig.driver !== "postgres"
    ) {
      return;
    }
    if (databasesLoading || databasesError) return;
    if (serverDatabases.length === 0 || !selectedDatabase) return;
    if (serverDatabases.includes(selectedDatabase)) return;
    const fallback = serverDatabases.includes(activeConfig.database)
      ? activeConfig.database
      : serverDatabases[0];
    if (fallback && fallback !== selectedDatabase) {
      void selectDatabase(activeId, fallback);
    }
    // serverDatabaseSignature tracks the list contents; serverDatabases is read
    // from the same render.
  }, [
    activeId,
    activeConfig,
    connected,
    databasesLoading,
    databasesError,
    serverDatabaseSignature,
    selectedDatabase,
    selectDatabase,
  ]);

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
      const result = await test(activeConfig, null, null);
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

  const handleSelectDatabase = (databaseName: string) => {
    if (!activeId || !connected) return;
    void selectDatabase(activeId, databaseName);
  };

  const handleRefreshSchema = () => {
    if (!activeId || !connected) return;
    reloadDatabases();
    void useSchemaTreeStore
      .getState()
      .refresh(activeId, selectedDatabase);
  };

  const handleOpenRelation = (node: SchemaTreeNode) => {
    if (!activeId || !connected) return;
    const schema = useSchemaTreeStore.getState();
    const qualified =
      schema.getQualifiedName(activeId, node.id, selectedDatabase) ??
      quoteIdentifier(node.name);
    const sql = `SELECT * FROM ${qualified} LIMIT 100;`;
    const tabId = useQueriesStore
      .getState()
      .createTab(activeId, sql, { databaseName: selectedDatabase });
    void execute(tabId, sql);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel">
      <div
        data-tauri-drag-region
        className={`@container flex h-10 min-w-0 shrink-0 items-center justify-between gap-1.5 overflow-hidden border-b border-border ${
          titlebarOverlay ? "pl-[76px] pr-1.5" : "px-2.5"
        }`}
      >
        <span
          data-tauri-drag-region
          title="Connections"
          className="min-w-0 flex-1 truncate whitespace-nowrap text-[10px] font-semibold uppercase tracking-[0.08em] text-muted"
        >
          <span
            data-tauri-drag-region
            className="hidden @min-[172px]:inline"
          >
            Connections
          </span>
        </span>
        <div className="flex shrink-0 items-center gap-0 overflow-hidden">
          <button
            type="button"
            className="btn btn-ghost btn-icon h-6 w-5 shrink-0"
            title="New connection"
            aria-label="New connection"
            onClick={openCreateDialog}
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon h-6 w-5 shrink-0"
            title="Edit connection"
            aria-label="Edit connection"
            disabled={!activeConfig}
            onClick={() => activeConfig && openEditDialog(activeConfig)}
          >
            <Icon name="edit" />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon h-6 w-5 shrink-0"
            title="Test connection"
            aria-label="Test connection"
            disabled={!activeConfig || testing}
            onClick={() => void handleQuickTest()}
          >
            {testing ? <Spinner /> : <Icon name="plug" />}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon h-6 w-5 shrink-0 hover:text-danger"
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
        <div ref={connectionMenuRef} className="relative flex items-center gap-1">
          <button
            type="button"
            className="flex h-[26px] min-w-0 flex-1 items-center gap-1.5 rounded-[5px] bg-[var(--subtle-fill)] px-1.5 text-left hover:bg-[var(--subtle-fill-hover)] disabled:opacity-55"
            onClick={() => setConnectionMenuOpen((open) => !open)}
            disabled={configs.length === 0}
            aria-label="Connection"
            aria-haspopup="listbox"
            aria-expanded={connectionMenuOpen}
          >
            {activeConfig ? (
              (() => {
                const environment = connectionEnvironment(activeConfig);
                const presentation = environmentPresentation(environment);
                return (
                  <>
                    {environment !== "none" ? (
                      <span
                        className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${presentation.dotClass}`}
                      />
                    ) : null}
                    <span className="min-w-0 flex-1 truncate text-[12px]">
                      {activeConfig.name || "Untitled"} —{" "}
                      {activeConfig.driver === "postgres" ? "PostgreSQL" : "SQLite"}
                    </span>
                    {isSshTunneled(activeConfig) ? (
                      <span className="shrink-0 rounded-[3px] border border-border-strong px-1 py-[0.5px] text-[8.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                        SSH
                      </span>
                    ) : null}
                    {isAlertEnvironment(environment) ||
                    environment === "local" ? (
                      <span
                        className={`shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[8.5px] font-semibold uppercase tracking-[0.05em] ${presentation.pillClass}`}
                      >
                        {presentation.shortLabel}
                      </span>
                    ) : null}
                    {activeConfig.readOnly ? (
                      <Icon name="lock" size={9} className="shrink-0 text-faint" />
                    ) : null}
                  </>
                );
              })()
            ) : (
              <span className="min-w-0 flex-1 truncate text-[12px] text-faint">
                No saved connections
              </span>
            )}
            <Icon name="chevronDown" size={9} className="shrink-0 text-faint" />
          </button>
          {connected ? (
            <>
              {activeConfig?.driver === "postgres" ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-icon shrink-0"
                  title="Inspect live PostgreSQL sessions and locks"
                  aria-label="Sessions"
                  onClick={() => {
                    setConnectionMenuOpen(false);
                    setSessionsOpen(true);
                  }}
                >
                  <Icon name="activity" />
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-ghost btn-icon shrink-0 hover:text-danger"
                title="Disconnect"
                aria-label="Disconnect"
                disabled={disconnecting}
                onClick={() => {
                  setConnectionMenuOpen(false);
                  void handleDisconnect();
                }}
              >
                {disconnecting ? <Spinner /> : <Icon name="unplug" />}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary h-[26px] shrink-0 px-2"
              title="Connect"
              disabled={!activeConfig || connecting}
              onClick={() => {
                setConnectionMenuOpen(false);
                void handleConnect();
              }}
            >
              {connecting ? (
                <Spinner className="border-white/40 border-t-white" />
              ) : (
                <Icon name="plug" size={10} />
              )}
              {connecting ? "Connecting…" : "Connect"}
            </button>
          )}
          {connectionMenuOpen ? (
            <div
              role="listbox"
              aria-label="Connections"
              className="absolute left-0 right-0 top-full z-40 mt-1 max-h-[240px] overflow-auto rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
            >
              {configs.map((config) => {
                const selected = config.id === activeId;
                const environment = connectionEnvironment(config);
                const presentation = environmentPresentation(environment);
                return (
                  <button
                    key={config.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={`flex w-full items-center gap-1.5 rounded-[4px] px-1.5 py-1 text-left text-[11px] ${
                      selected
                        ? "bg-[var(--active)] text-fg"
                        : "text-muted hover:bg-[var(--hover)] hover:text-fg"
                    }`}
                    onClick={() => {
                      setActive(config.id);
                      setConnectionMenuOpen(false);
                    }}
                  >
                    <span
                      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                        environment === "none"
                          ? "bg-border-strong"
                          : presentation.dotClass
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {config.name || "Untitled"} —{" "}
                      {config.driver === "postgres" ? "PostgreSQL" : "SQLite"}
                    </span>
                    {isSshTunneled(config) ? (
                      <span className="shrink-0 rounded-[3px] border border-border-strong px-1 py-[0.5px] text-[8.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                        SSH
                      </span>
                    ) : null}
                    {environment !== "none" ? (
                      <span
                        className={`shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[8.5px] font-semibold uppercase tracking-[0.05em] ${presentation.pillClass}`}
                      >
                        {presentation.label}
                      </span>
                    ) : null}
                    {config.readOnly ? (
                      <Icon name="lock" size={9} className="shrink-0 text-faint" />
                    ) : null}
                    {selected ? (
                      <Icon name="check" size={9} className="shrink-0 text-accent" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {session ? (
          <div
            className="flex min-w-0 items-center gap-1.5 px-0.5 text-[10px] text-muted"
            title={`${session.serverVersion} · ${selectedDatabase ?? session.database}`}
          >
            <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
            <span className="truncate">
              {session.serverVersion} · {selectedDatabase ?? session.database}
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
              <div className="mt-0.5 text-[9.5px] tabular-nums opacity-80">
                SQLSTATE {operationError.sqlState}
              </div>
            ) : null}
          </div>
        ) : null}

        {testResult ? (
          <div className="flex items-start gap-1 rounded-[5px] border border-success/40 bg-success/10 p-1.5 text-[10.5px] text-success">
            <Icon name="check" size={11} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">
              {testResult.serverVersion} · <span className="tabular-nums">{testResult.latencyMs} ms</span>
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
          className="flex h-[21px] items-center rounded-[6px] bg-[var(--subtle-fill)] p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={sidebarView === "schema"}
            className={`h-full rounded-[4px] px-2 text-[10px] font-medium ${
              sidebarView === "schema"
                ? "bg-panel text-fg shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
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
            className={`h-full rounded-[4px] px-2 text-[10px] font-medium ${
              sidebarView === "workbooks"
                ? "bg-panel text-fg shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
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
          databaseName={selectedDatabase}
          driver={driver}
          databases={databases}
          databasesLoading={databasesLoading}
          databasesError={databasesError}
          onDatabaseChange={handleSelectDatabase}
          onRefresh={handleRefreshSchema}
          onOpenRelation={handleOpenRelation}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center px-4 text-center text-[11px] text-faint">
          Create a connection to get started.
        </div>
      )}

      {sessionsOpen &&
      activeId &&
      activeConfig &&
      session &&
      activeConfig.driver === "postgres" ? (
        <SessionsModal
          connectionId={activeId}
          connectionName={activeConfig.name || "Untitled"}
          databaseName={selectedDatabase ?? null}
          environment={connectionEnvironment(activeConfig)}
          readOnly={!!activeConfig.readOnly || !!session.readOnly}
          onClose={() => setSessionsOpen(false)}
        />
      ) : null}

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

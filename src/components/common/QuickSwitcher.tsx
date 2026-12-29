import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type {
  ConnectionConfig,
  QueryHistoryEntry,
  Workbook,
  WorkbookQuery,
} from "../../bindings";
import { historyClear, historyDelete, historyList } from "../../api/history";
import { normalizeAppError } from "../../api/invoke";
import { useQueryExecution } from "../../hooks/useQueryExecution";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import {
  getConnectionSchemaTrees,
  useSchemaTreeStore,
} from "../../stores/schemaTree";
import { useWorkbooksStore } from "../../stores/workbooks";
import { selectedSidebarDatabase } from "../../utils/databaseSelection";
import { openWorkbookQueryInTab } from "../../utils/workbookTabs";
import {
  buildRelationSelectSql,
  collectLoadedRelations,
  insertSqlSnippet,
  matchesQuickQuery,
  type QuickRelation,
} from "../../utils/quickSwitcher";
import { Icon, type IconName } from "./Icons";
import { Spinner } from "./Spinner";

type QuickItem =
  | { kind: "relation"; key: string; relation: QuickRelation }
  | { kind: "connection"; key: string; config: ConnectionConfig; connected: boolean }
  | { kind: "workbook"; key: string; workbook: Workbook; query: WorkbookQuery }
  | { kind: "history"; key: string; entry: QueryHistoryEntry };

type QuickSection = {
  id: "relations" | "connections" | "workbooks" | "history";
  label: string;
  items: QuickItem[];
  empty: string;
  start: number;
  action?: ReactNode;
};

function driverLabel(config: ConnectionConfig): string {
  return config.driver === "postgres" ? "PostgreSQL" : "SQLite";
}

function connectionSubtitle(config: ConnectionConfig): string {
  if (config.driver === "postgres") {
    return `${config.host}:${config.port}/${config.database}`;
  }
  return config.path;
}

function connectionSearchParts(config: ConnectionConfig): string[] {
  if (config.driver === "postgres") {
    return [
      config.name,
      "postgres",
      "postgresql",
      config.host,
      String(config.port),
      config.database,
      config.username,
    ];
  }
  return [config.name, "sqlite", config.path];
}

function relationIcon(kind: QuickRelation["kind"]): IconName {
  if (kind === "view") return "view";
  if (kind === "materializedView") return "materializedView";
  return "table";
}

function relationKindLabel(kind: QuickRelation["kind"]): string {
  if (kind === "view") return "View";
  if (kind === "materializedView") return "Mat View";
  return "Table";
}

function formatHistoryTime(executedAt: number): string {
  const date = new Date(executedAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function historyStatusClass(status: QueryHistoryEntry["status"]): string {
  switch (status) {
    case "failed":
      return "text-danger";
    case "canceled":
    case "truncated":
      return "text-warn";
    case "success":
      return "text-faint";
  }
}

export function QuickSwitcher({ onClose }: { onClose: () => void }) {
  const configs = useConnectionsStore((state) => state.configs);
  const sessions = useConnectionsStore((state) => state.sessions);
  const activeConnectionId = useConnectionsStore((state) => state.activeConnectionId);
  const setActive = useConnectionsStore((state) => state.setActive);
  const connect = useConnectionsStore((state) => state.connect);
  const schemaTrees = useSchemaTreeStore((state) => state.trees);
  const workbooks = useWorkbooksStore((state) => state.workbooks);
  const queriesByWorkbook = useWorkbooksStore(
    (state) => state.queriesByWorkbook,
  );
  const workbooksLoaded = useWorkbooksStore((state) => state.loaded);
  const workbooksLoading = useWorkbooksStore((state) => state.loading);
  const loadWorkbooks = useWorkbooksStore((state) => state.load);
  const { execute } = useQueryExecution();

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [history, setHistory] = useState<QueryHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!workbooksLoaded && !workbooksLoading) void loadWorkbooks();
  }, [workbooksLoaded, workbooksLoading, loadWorkbooks]);

  useEffect(() => {
    let cancelled = false;
    setHistoryLoading(true);
    const handle = window.setTimeout(() => {
      historyList({ search: query.trim() || null, limit: 50 })
        .then((entries) => {
          if (cancelled) return;
          setHistory(entries);
          setHistoryError(null);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setHistory([]);
          setHistoryError(normalizeAppError(error).message);
        })
        .finally(() => {
          if (!cancelled) setHistoryLoading(false);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [query]);

  const connectionTrees = useMemo(
    () =>
      activeConnectionId
        ? getConnectionSchemaTrees(schemaTrees, activeConnectionId)
        : [],
    [schemaTrees, activeConnectionId],
  );

  const relations = useMemo(() => {
    const loadedTrees = connectionTrees.filter(
      (entry) =>
        entry.tree.rootsState === "loaded" || entry.tree.roots.length > 0,
    );
    const includeDatabase =
      loadedTrees.filter((entry) => entry.tree.rootsState === "loaded").length >
      1;
    return loadedTrees.flatMap((entry) =>
      collectLoadedRelations(entry.tree.roots, {
        databaseName: entry.databaseName,
        includeDatabase,
      }),
    );
  }, [connectionTrees]);

  const hasLoadedSchema = useMemo(
    () =>
      connectionTrees.some(
        (entry) =>
          entry.tree.rootsState === "loaded" || entry.tree.roots.length > 0,
      ),
    [connectionTrees],
  );

  const filteredRelations = useMemo(
    () =>
      relations
        .filter((relation) =>
          matchesQuickQuery(
            query,
            relation.name,
            relation.qualifiedName,
            relation.displayName,
            relation.databaseName,
            relation.detail,
            relation.kind,
          ),
        )
        .slice(0, 60),
    [relations, query],
  );

  const filteredConnections = useMemo(
    () =>
      configs.filter((config) =>
        matchesQuickQuery(query, ...connectionSearchParts(config)),
      ),
    [configs, query],
  );

  const filteredHistory = useMemo(
    () =>
      history.filter((entry) =>
        matchesQuickQuery(
          query,
          entry.sql,
          entry.connectionName,
          entry.driver,
          entry.status,
        ),
      ),
    [history, query],
  );

  const workbookItems: QuickItem[] = [];
  for (const workbook of workbooks) {
    for (const savedQuery of queriesByWorkbook[workbook.id] ?? []) {
      if (
        matchesQuickQuery(
          query,
          savedQuery.title,
          workbook.name,
          savedQuery.sql,
        )
      ) {
        workbookItems.push({
          kind: "workbook",
          key: `workbook:${savedQuery.id}`,
          workbook,
          query: savedQuery,
        });
      }
    }
  }
  const filteredWorkbookItems = workbookItems.slice(0, 60);

  const relationItems: QuickItem[] = filteredRelations.map((relation) => ({
    kind: "relation",
    key: `relation:${relation.nodeId}`,
    relation,
  }));
  const connectionItems: QuickItem[] = filteredConnections.map((config) => ({
    kind: "connection",
    key: `connection:${config.id}`,
    config,
    connected: !!sessions[config.id],
  }));
  const historyItems: QuickItem[] = filteredHistory.map((entry) => ({
    kind: "history",
    key: `history:${entry.id}`,
    entry,
  }));

  const rawGroups: Array<Omit<QuickSection, "start">> = [
    {
      id: "relations",
      label: "Tables & Views",
      items: relationItems,
      empty: !activeConnectionId
        ? "No active connection"
        : hasLoadedSchema
          ? query.trim()
            ? "No matching tables or views"
            : "No loaded tables or views"
          : "No schema loaded for this connection",
    },
    {
      id: "connections",
      label: "Connections",
      items: connectionItems,
      empty: configs.length === 0 ? "No saved connections" : "No matching connections",
    },
    {
      id: "workbooks",
      label: "Workbooks",
      items: filteredWorkbookItems,
      empty:
        workbooks.length === 0
          ? "No saved workbook queries"
          : "No matching workbook queries",
    },
    {
      id: "history",
      label: "Query History",
      items: historyItems,
      empty: historyLoading
        ? "Searching history…"
        : historyError
          ? "History unavailable"
          : "No matching query history",
      action:
        history.length > 0 ? (
          <button
            type="button"
            className="btn btn-ghost h-[17px] px-1.5 text-[9.5px] text-faint hover:text-danger"
            title="Clear all query history"
            onClick={(event) => void handleClearHistory(event)}
          >
            Clear
          </button>
        ) : undefined,
    },
  ];

  const flatItems: QuickItem[] = [];
  const sections: QuickSection[] = rawGroups.map((group) => {
    const start = flatItems.length;
    flatItems.push(...group.items);
    return { ...group, start };
  });

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    setSelectedIndex((current) =>
      flatItems.length === 0 ? 0 : Math.min(current, flatItems.length - 1),
    );
  }, [flatItems.length]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const selected = list.querySelector<HTMLElement>(
      `[data-quick-index="${selectedIndex}"]`,
    );
    selected?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, flatItems.length]);

  async function handleClearHistory(event: ReactMouseEvent) {
    event.preventDefault();
    event.stopPropagation();
    setActionError(null);
    try {
      await historyClear(null);
      setHistory([]);
      setHistoryError(null);
    } catch (error) {
      setActionError(normalizeAppError(error).message);
    } finally {
      inputRef.current?.focus();
    }
  }

  async function handleDeleteHistory(event: ReactMouseEvent, id: number) {
    event.preventDefault();
    event.stopPropagation();
    setActionError(null);
    try {
      await historyDelete(id);
      setHistory((previous) => previous.filter((entry) => entry.id !== id));
      setHistoryError(null);
    } catch (error) {
      setActionError(normalizeAppError(error).message);
    } finally {
      inputRef.current?.focus();
    }
  }

  async function executeItem(item: QuickItem, pasteIntoActive: boolean) {
    setActionError(null);
    const queries = useQueriesStore.getState();
    if (item.kind === "relation") {
      if (!activeConnectionId) {
        setActionError("No active connection.");
        return;
      }
      const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);
      const databaseName =
        item.relation.databaseName ??
        selectedSidebarDatabase(activeConnectionId);
      if (pasteIntoActive) {
        if (active && !active.running) {
          queries.updateSql(
            active.id,
            insertSqlSnippet(active.sql, item.relation.qualifiedName),
          );
        } else {
          queries.createTab(activeConnectionId, item.relation.qualifiedName, {
            databaseName,
          });
        }
      } else {
        const sql = buildRelationSelectSql(item.relation.qualifiedName);
        const tabId = queries.createTab(activeConnectionId, sql, {
          databaseName,
        });
        void execute(tabId, sql);
      }
      onClose();
      return;
    }
    if (item.kind === "workbook") {
      if (pasteIntoActive) {
        const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);
        if (active && !active.running) {
          queries.updateSql(active.id, item.query.sql);
          onClose();
          return;
        }
      }
      openWorkbookQueryInTab(item.workbook, item.query);
      onClose();
      return;
    }
    if (item.kind === "connection") {
      const connectionId = item.config.id;
      setActive(connectionId);
      onClose();
      if (!sessions[connectionId]) {
        void connect(connectionId).catch(() => {
          // connection error is surfaced by the connections store
        });
      }
      return;
    }
    const entry = item.entry;
    const hasSavedConnection = configs.some(
      (config) => config.id === entry.connectionId,
    );
    const targetConnectionId = hasSavedConnection
      ? entry.connectionId
      : activeConnectionId;
    const targetConfig = configs.find(
      (config) => config.id === targetConnectionId,
    );
    const targetDatabase =
      targetConfig?.driver === "sqlite"
        ? "main"
        : (targetConfig?.database ?? null);
    if (pasteIntoActive) {
      const active = queries.tabs.find((tab) => tab.id === queries.activeTabId);
      if (active && !active.running) {
        queries.updateSql(active.id, entry.sql);
      } else {
        queries.createTab(targetConnectionId, entry.sql, {
          databaseName: targetDatabase,
        });
      }
    } else {
      queries.createTab(targetConnectionId, entry.sql, {
        databaseName: targetDatabase,
      });
    }
    onClose();
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.tagName === "BUTTON") return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (flatItems.length > 0) {
        setSelectedIndex((current) => (current + 1) % flatItems.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (flatItems.length > 0) {
        setSelectedIndex(
          (current) => (current - 1 + flatItems.length) % flatItems.length,
        );
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = flatItems[selectedIndex];
      if (item) void executeItem(item, event.altKey);
    }
  }

  const activeDescendant =
    flatItems.length > 0 ? `quick-switcher-item-${selectedIndex}` : undefined;

  return (
    <div
      className="fixed inset-0 z-[60] flex justify-center bg-black/45 px-4 pt-[12vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quick Switcher"
        className="flex max-h-[68vh] w-[640px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-panel shadow-[0_22px_60px_rgba(0,0,0,0.5)]"
        onKeyDown={handleKeyDown}
      >
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <span className="text-faint">
            <Icon name="search" size={14} />
          </span>
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls="quick-switcher-list"
            aria-activedescendant={activeDescendant}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Jump to a table, view, connection, workbook query, or past query…"
            spellCheck={false}
            autoComplete="off"
          />
          <span className="rounded-[4px] border border-border bg-bg/60 px-1.5 py-[1px] font-mono text-[9.5px] text-faint">
            esc
          </span>
        </div>

        <div
          id="quick-switcher-list"
          ref={listRef}
          role="listbox"
          aria-label="Quick switch results"
          className="min-h-0 flex-1 overflow-auto px-1.5 py-1.5"
        >
          {sections.map((section) => (
            <div key={section.id} className="mb-1.5 last:mb-0">
              <div className="flex h-6 items-center justify-between px-1.5">
                <span className="text-[9.5px] font-semibold uppercase tracking-[0.08em] text-faint">
                  {section.label}
                </span>
                <span className="flex items-center gap-1.5">
                  {section.id === "history" && historyLoading ? <Spinner /> : null}
                  {section.action}
                </span>
              </div>

              {section.id === "history" && historyError ? (
                <div className="px-1.5 py-1 text-[10.5px] text-danger">
                  {historyError}
                </div>
              ) : null}

              {section.items.length === 0 ? (
                <div className="px-1.5 py-1.5 text-[10.5px] text-faint">
                  {section.empty}
                </div>
              ) : (
                section.items.map((item, localIndex) => {
                  const index = section.start + localIndex;
                  const selected = index === selectedIndex;
                  const commonProps = {
                    id: `quick-switcher-item-${index}`,
                    role: "option" as const,
                    "aria-selected": selected,
                    "data-quick-index": index,
                    className: `flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left ${
                      selected ? "bg-[var(--selection)]" : "hover:bg-[var(--hover)]"
                    }`,
                    onMouseEnter: () => setSelectedIndex(index),
                    onMouseDown: (event: ReactMouseEvent) => event.preventDefault(),
                    onClick: (event: ReactMouseEvent) =>
                      void executeItem(item, event.altKey),
                  };
                  if (item.kind === "relation") {
                    return (
                      <div key={item.key} {...commonProps}>
                        <span className="shrink-0 text-accent">
                          <Icon name={relationIcon(item.relation.kind)} size={12} />
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg">
                          {item.relation.displayName ?? item.relation.qualifiedName}
                        </span>
                        {item.relation.detail ? (
                          <span className="hidden max-w-[150px] truncate text-[10px] text-faint sm:inline">
                            {item.relation.detail}
                          </span>
                        ) : null}
                        <span className="shrink-0 rounded-[3px] border border-border bg-bg/50 px-1 text-[9px] uppercase tracking-wide text-muted">
                          {relationKindLabel(item.relation.kind)}
                        </span>
                      </div>
                    );
                  }
                  if (item.kind === "workbook") {
                    return (
                      <div key={item.key} {...commonProps}>
                        <span className="shrink-0 text-accent">
                          <Icon name="folder" size={12} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11.5px] font-medium text-fg">
                            {item.query.title}
                          </div>
                          <div className="mt-0.5 truncate text-[9.5px] text-faint">
                            {item.workbook.name} · {item.query.sql.replace(/\s+/g, " ").trim()}
                          </div>
                        </div>
                        <span className="shrink-0 rounded-[3px] border border-border bg-bg/50 px-1 text-[9px] uppercase tracking-wide text-muted">
                          Workbook
                        </span>
                      </div>
                    );
                  }
                  if (item.kind === "connection") {
                    return (
                      <div key={item.key} {...commonProps}>
                        <span
                          className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                            item.connected ? "bg-success" : "bg-faint"
                          }`}
                        />
                        <span className="shrink-0 text-muted">
                          <Icon name="plug" size={12} />
                        </span>
                        <span className="min-w-0 max-w-[190px] truncate text-[11.5px] text-fg">
                          {item.config.name || "Untitled"}
                        </span>
                        <span className="shrink-0 text-[9.5px] uppercase tracking-wide text-muted">
                          {driverLabel(item.config)}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-right font-mono text-[10px] text-faint">
                          {connectionSubtitle(item.config)}
                        </span>
                        <span className="shrink-0 text-[9.5px] text-muted">
                          {item.connected ? "Switch" : "Connect"}
                        </span>
                      </div>
                    );
                  }
                  const entry = item.entry;
                  const collapsedSql = entry.sql.replace(/\s+/g, " ").trim();
                  return (
                    <div key={item.key} {...commonProps}>
                      <span className="shrink-0 text-muted">
                        <Icon name="history" size={12} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px] text-fg">
                          {collapsedSql}
                        </div>
                        <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[9.5px] text-faint">
                          <span className="truncate">{entry.connectionName}</span>
                          <span>·</span>
                          <span className="uppercase">{entry.driver}</span>
                          <span>·</span>
                          <span className="shrink-0">{formatHistoryTime(entry.executedAt)}</span>
                          <span>·</span>
                          <span className={`shrink-0 ${historyStatusClass(entry.status)}`}>
                            {entry.status}
                          </span>
                          {entry.errorMessage ? (
                            <>
                              <span>·</span>
                              <span className="truncate text-danger">{entry.errorMessage}</span>
                            </>
                          ) : null}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-danger"
                        title="Delete history entry"
                        aria-label="Delete history entry"
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => void handleDeleteHistory(event, entry.id)}
                      >
                        <Icon name="x" size={9} />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          ))}
        </div>

        {actionError ? (
          <div className="flex shrink-0 items-center gap-1.5 border-t border-danger/30 bg-danger/10 px-3 py-1.5 text-[10.5px] text-danger">
            <Icon name="alert" size={11} />
            <span className="min-w-0 truncate">{actionError}</span>
          </div>
        ) : null}

        <div className="flex h-7 shrink-0 items-center justify-between border-t border-border bg-panel2 px-3 text-[9.5px] text-faint">
          <span>
            <span className="font-mono text-muted">↑↓</span> navigate ·{" "}
            <span className="font-mono text-muted">↵</span> open ·{" "}
            <span className="font-mono text-muted">⌥↵</span> paste ·{" "}
            <span className="font-mono text-muted">esc</span> close
          </span>
          <span>{flatItems.length} results</span>
        </div>
      </div>
    </div>
  );
}

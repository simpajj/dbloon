import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type {
  AppError,
  ConnectionId,
  DbDriver,
  SchemaNodeKind,
} from "../../bindings";
import { Icon, type IconName } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import {
  filterSchemaNodes,
  getSchemaTree,
  resolveNodeQualifiedParts,
  useSchemaTreeStore,
} from "../../stores/schemaTree";
import type { SchemaTreeNode } from "../../types/ui";
import { DdlViewerModal } from "./DdlViewerModal";
import { ExportTableModal } from "./ExportTableModal";
import { ImportTableModal } from "./ImportTableModal";

function iconForKind(kind: SchemaNodeKind): IconName {
  switch (kind) {
    case "database":
      return "database";
    case "schema":
      return "folder";
    case "folder":
      return "folder";
    case "table":
      return "table";
    case "view":
      return "view";
    case "materializedView":
      return "materializedView";
    case "column":
      return "column";
    case "index":
      return "index";
    case "constraint":
      return "constraint";
    case "trigger":
      return "trigger";
  }
}

const RELATION_KINDS: ReadonlySet<SchemaNodeKind> = new Set([
  "table",
  "view",
  "materializedView",
]);

function isRelation(node: SchemaTreeNode): boolean {
  return RELATION_KINDS.has(node.kind);
}

const DDL_KINDS: ReadonlySet<SchemaNodeKind> = new Set([
  "table",
  "view",
  "materializedView",
  "index",
  "trigger",
]);

function isDdlNode(node: SchemaTreeNode): boolean {
  return DDL_KINDS.has(node.kind);
}

type TreeRowProps = {
  node: SchemaTreeNode;
  depth: number;
  expandedMap: Record<string, boolean>;
  searchActive: boolean;
  columnErrors: Record<string, AppError | null>;
  onToggle: (nodeId: string) => void;
  onRetry: (nodeId: string) => void;
  onOpenRelation: (node: SchemaTreeNode) => void;
  onExportRelation: (node: SchemaTreeNode) => void;
  onContextMenu: (node: SchemaTreeNode, x: number, y: number) => void;
};

function TreeRow({
  node,
  depth,
  expandedMap,
  searchActive,
  columnErrors,
  onToggle,
  onRetry,
  onOpenRelation,
  onExportRelation,
  onContextMenu,
}: TreeRowProps) {
  const hasChevron = node.expandable;
  const children = node.children ?? [];
  const expanded = searchActive || !!expandedMap[node.id];
  const showChildren = expanded || searchActive;
  const relation = isRelation(node);
  const columnError = searchActive ? (columnErrors[node.id] ?? null) : null;

  const handleRowClick = () => {
    if (node.expandable) onToggle(node.id);
  };

  const handleQuickOpen = (event: MouseEvent) => {
    event.stopPropagation();
    onOpenRelation(node);
  };

  const handleDoubleClick = (event: MouseEvent) => {
    event.stopPropagation();
    if (relation) onOpenRelation(node);
  };

  const handleExport = (event: MouseEvent) => {
    event.stopPropagation();
    onExportRelation(node);
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (!isDdlNode(node)) return;
    event.preventDefault();
    event.stopPropagation();
    onContextMenu(node, event.clientX, event.clientY);
  };

  return (
    <div>
      <div
        role="treeitem"
        aria-expanded={hasChevron ? showChildren : undefined}
        className="group flex h-[22px] cursor-default items-center gap-1 rounded-[4px] pr-1 text-[12px] hover:bg-[var(--hover)]"
        style={{ paddingLeft: 4 + depth * 12 }}
        onClick={handleRowClick}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        title={node.detail ? `${node.name} — ${node.detail}` : node.name}
      >
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-faint">
          {hasChevron ? (
            <Icon name={showChildren ? "chevronDown" : "chevronRight"} size={11} />
          ) : null}
        </span>
        <span
          className={`shrink-0 ${
            node.kind === "table" || node.kind === "view" || node.kind === "materializedView"
              ? "text-accent"
              : "text-muted"
          }`}
        >
          <Icon name={iconForKind(node.kind)} size={12} />
        </span>
        <span className="min-w-0 truncate text-[11.5px]">{node.name}</span>
        {node.detail ? (
          <span className="min-w-0 truncate text-[10px] text-faint">{node.detail}</span>
        ) : null}
        {node.childrenState === "loading" ? (
          <Spinner className="ml-auto" />
        ) : relation ? (
          <span className="ml-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-muted opacity-0 hover:bg-[var(--active)] hover:text-accent group-hover:opacity-100"
              title="Export Table Data…"
              aria-label={`Export ${node.name} data`}
              onClick={handleExport}
            >
              <Icon name="download" size={9} />
            </button>
            <button
              type="button"
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-muted opacity-0 hover:bg-[var(--active)] hover:text-accent group-hover:opacity-100"
              title="Run SELECT * LIMIT 100 in a new query tab"
              aria-label={`Query ${node.name}`}
              onClick={handleQuickOpen}
            >
              <Icon name="play" size={9} />
            </button>
          </span>
        ) : null}
      </div>

      {showChildren && node.childrenState === "loading" && children.length === 0 ? (
        <div
          className="flex h-[20px] items-center gap-1.5 text-[10px] text-faint"
          style={{ paddingLeft: 4 + (depth + 1) * 12 }}
        >
          <Spinner />
          <span>Loading…</span>
        </div>
      ) : null}

      {showChildren && node.childrenState === "error" ? (
        <div
          className="flex items-center gap-1.5 py-0.5 pr-1 text-[10px] text-danger"
          style={{ paddingLeft: 4 + (depth + 1) * 12 }}
        >
          <Icon name="alert" size={10} />
          <span className="min-w-0 truncate" title={node.error?.message}>
            {node.error?.message ?? "Failed to load schema"}
          </span>
          <button
            type="button"
            className="btn btn-ghost h-[17px] px-1.5 text-[10px]"
            onClick={(event) => {
              event.stopPropagation();
              onRetry(node.id);
            }}
          >
            Retry
          </button>
        </div>
      ) : null}

      {searchActive && node.childrenState === "unloaded" && node.expandable ? (
        <div
          className="flex h-[20px] items-center text-[10px] text-faint"
          style={{ paddingLeft: 4 + (depth + 1) * 12 }}
        >
          <span>Expand to load children</span>
        </div>
      ) : null}

      {showChildren && columnError ? (
        <div
          className="truncate py-0.5 pr-1 text-[10px] text-danger"
          style={{ paddingLeft: 4 + (depth + 1) * 12 }}
          title={columnError.message}
        >
          Columns unavailable for autocomplete: {columnError.message}
        </div>
      ) : null}

      {showChildren && children.length > 0
        ? children.map((child) => (
            <TreeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              expandedMap={expandedMap}
              searchActive={searchActive}
              columnErrors={columnErrors}
              onToggle={onToggle}
              onRetry={onRetry}
              onOpenRelation={onOpenRelation}
              onExportRelation={onExportRelation}
              onContextMenu={onContextMenu}
            />
          ))
        : null}
    </div>
  );
}

export function SchemaTree({
  connectionId,
  connected,
  databaseName = null,
  driver = "postgres",
  databases = [],
  databasesLoading = false,
  databasesError = null,
  onDatabaseChange,
  onRefresh,
  onOpenRelation,
}: {
  connectionId: ConnectionId;
  connected: boolean;
  databaseName?: string | null;
  driver?: DbDriver;
  databases?: string[];
  databasesLoading?: boolean;
  databasesError?: AppError | null;
  onDatabaseChange?: (databaseName: string) => void;
  onRefresh?: () => void;
  onOpenRelation: (node: SchemaTreeNode) => void;
}) {
  const tree = useSchemaTreeStore((state) =>
    getSchemaTree(state, connectionId, databaseName),
  );
  const loadRoots = useSchemaTreeStore((state) => state.loadRoots);
  const refresh = useSchemaTreeStore((state) => state.refresh);
  const toggleNode = useSchemaTreeStore((state) => state.toggleNode);
  const retryNode = useSchemaTreeStore((state) => state.retryNode);
  const setSearch = useSchemaTreeStore((state) => state.setSearch);
  const [contextMenu, setContextMenu] = useState<{
    node: SchemaTreeNode;
    x: number;
    y: number;
  } | null>(null);
  const [exportTarget, setExportTarget] = useState<{
    node: SchemaTreeNode;
    schema: string | null;
  } | null>(null);
  const [ddlTarget, setDdlTarget] = useState<SchemaTreeNode | null>(null);
  const [importTarget, setImportTarget] = useState<{
    node: SchemaTreeNode;
    schema: string | null;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(event.target as Node)
      ) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [contextMenu]);

  const openContextMenu = (node: SchemaTreeNode, x: number, y: number) => {
    const menuWidth = 210;
    const itemCount = isRelation(node) ? (node.kind === "table" ? 4 : 3) : 1;
    const menuHeight = 10 + itemCount * 26;
    setContextMenu({
      node,
      x: Math.max(4, Math.min(x, window.innerWidth - menuWidth - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - menuHeight - 4)),
    });
  };

  const openExport = (node: SchemaTreeNode) => {
    const schema = tree
      ? (resolveNodeQualifiedParts(tree.roots, node.id)?.schema ?? null)
      : null;
    setContextMenu(null);
    setExportTarget({ node, schema });
  };

  const openImport = (node: SchemaTreeNode) => {
    const schema = tree
      ? (resolveNodeQualifiedParts(tree.roots, node.id)?.schema ?? null)
      : null;
    setContextMenu(null);
    setImportTarget({ node, schema });
  };

  const openDdl = (node: SchemaTreeNode) => {
    setContextMenu(null);
    setDdlTarget(node);
  };

  useEffect(() => {
    setContextMenu(null);
    setExportTarget(null);
    setDdlTarget(null);
    setImportTarget(null);
  }, [connectionId, databaseName]);

  useEffect(() => {
    if (!connected) return;
    if (
      !tree ||
      tree.databaseName !== databaseName ||
      tree.rootsState === "idle"
    ) {
      void loadRoots(connectionId, databaseName);
    }
  }, [connected, connectionId, databaseName, tree, loadRoots]);

  const search = tree?.search ?? "";
  const searchActive = search.trim().length > 0;
  const filteredRoots = useMemo(
    () => (tree ? filterSchemaNodes(tree.roots, search, tree.columnsByNode) : []),
    [tree, search],
  );

  if (!connected) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 text-center text-[11px] text-faint">
        Connect to browse tables, views, and columns.
      </div>
    );
  }

  const rootsState = tree?.rootsState ?? "idle";
  const databaseOptions =
    databaseName && !databases.includes(databaseName)
      ? [databaseName, ...databases]
      : databases;
  const refreshAll = () => {
    if (onRefresh) {
      onRefresh();
      return;
    }
    void refresh(connectionId, databaseName);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-2 pt-1.5 pb-1">
        <span className="shrink-0 text-faint" aria-hidden>
          <Icon name="database" size={11} />
        </span>
        <select
          aria-label="Database"
          title={driver === "sqlite" ? "SQLite database" : "Database inspected in the Schema sidebar"}
          className="input h-[22px] min-w-0 flex-1 border-transparent bg-[var(--subtle-fill)] py-0 text-[11px] hover:bg-[var(--subtle-fill-hover)]"
          value={driver === "sqlite" ? "main" : (databaseName ?? "")}
          disabled={
            driver === "sqlite" ||
            (driver === "postgres" &&
              databasesLoading &&
              databases.length === 0)
          }
          onChange={(event) => {
            const next = event.target.value;
            if (next && next !== databaseName) onDatabaseChange?.(next);
          }}
        >
          {driver === "sqlite" ? (
            <option value="main">main</option>
          ) : (
            <>
              {databaseName === null ? <option value="">Default</option> : null}
              {databaseOptions.map((database) => (
                <option key={database} value={database}>
                  {database}
                </option>
              ))}
            </>
          )}
        </select>
        {driver === "postgres" && databasesLoading ? <Spinner /> : null}
      </div>
      {databasesError ? (
        <div
          className="mx-2 mb-1 flex items-center gap-1 rounded-[4px] border border-danger/40 bg-danger/10 px-1.5 py-1 text-[10px] text-danger"
          title={databasesError.message}
        >
          <span className="min-w-0 flex-1 truncate">
            Databases unavailable: {databasesError.message}
          </span>
          <button
            type="button"
            className="btn btn-ghost h-[17px] px-1.5 text-[10px]"
            onClick={refreshAll}
          >
            Retry
          </button>
        </div>
      ) : null}
      <div className="flex items-center gap-1 px-2 pb-1.5">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-faint">
            <Icon name="search" size={11} />
          </span>
          <input
            className="input h-[22px] border-transparent bg-[var(--subtle-fill)] pl-6 text-[11px] hover:bg-[var(--subtle-fill-hover)]"
            value={search}
            onChange={(event) =>
              setSearch(connectionId, event.target.value, databaseName)
            }
            placeholder="Filter schema…"
            spellCheck={false}
          />
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          title={
            driver === "postgres"
              ? "Refresh databases and schema"
              : "Refresh schema"
          }
          onClick={refreshAll}
        >
          <Icon name="refresh" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-1 pb-2" role="tree">
        {rootsState === "loading" && !tree?.roots.length ? (
          <div className="flex items-center gap-2 px-2 py-2 text-[11px] text-muted">
            <Spinner /> Loading schema…
          </div>
        ) : null}
        {rootsState === "error" ? (
          <div className="mx-1 rounded-[5px] border border-danger/40 bg-danger/10 p-2 text-[11px] text-danger">
            <div className="font-medium">{tree?.rootsError?.message ?? "Failed to load schema"}</div>
            {tree?.rootsError?.detail ? (
              <div className="mt-0.5 opacity-85">{tree.rootsError.detail}</div>
            ) : null}
            <button
              type="button"
              className="btn mt-1.5 h-[19px] text-[10px]"
              onClick={refreshAll}
            >
              Retry
            </button>
          </div>
        ) : null}
        {rootsState === "loaded" && tree && tree.roots.length === 0 ? (
          <div className="px-2 py-2 text-[11px] text-faint">No schema objects found.</div>
        ) : null}
        {tree && filteredRoots.length > 0
          ? filteredRoots.map((node) => (
              <TreeRow
                key={node.id}
                node={node}
                depth={0}
                expandedMap={tree.expanded}
                searchActive={searchActive}
                columnErrors={tree.columnErrors}
                onToggle={(nodeId) =>
                  void toggleNode(connectionId, nodeId, databaseName)
                }
                onRetry={(nodeId) =>
                  void retryNode(connectionId, nodeId, databaseName)
                }
                onOpenRelation={onOpenRelation}
                onExportRelation={openExport}
                onContextMenu={openContextMenu}
              />
            ))
          : null}
        {searchActive && filteredRoots.length === 0 && rootsState === "loaded" ? (
          <div className="px-2 py-2 text-[11px] text-faint">No matches for “{search}”.</div>
        ) : null}
      </div>

      {contextMenu ? (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="Schema node actions"
          className="fixed z-[70] w-[200px] rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
            onClick={() => openDdl(contextMenu.node)}
          >
            <Icon name="code" size={10} />
            <span>View DDL…</span>
          </button>
          {isRelation(contextMenu.node) ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                onClick={() => openExport(contextMenu.node)}
              >
                <Icon name="download" size={10} />
                <span>Export Table Data…</span>
              </button>
              {contextMenu.node.kind === "table" ? (
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                  onClick={() => openImport(contextMenu.node)}
                >
                  <Icon name="upload" size={10} />
                  <span>Import Data…</span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                onClick={() => {
                  const node = contextMenu.node;
                  setContextMenu(null);
                  onOpenRelation(node);
                }}
              >
                <Icon name="play" size={9} />
                <span>Query SELECT * LIMIT 100</span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {exportTarget ? (
        <ExportTableModal
          key={`${databaseName ?? ""}:${exportTarget.node.id}`}
          connectionId={connectionId}
          databaseName={databaseName}
          node={exportTarget.node}
          schemaHint={exportTarget.schema}
          onClose={() => setExportTarget(null)}
        />
      ) : null}

      {importTarget ? (
        <ImportTableModal
          key={`${databaseName ?? ""}:${importTarget.node.id}:import`}
          connectionId={connectionId}
          databaseName={databaseName}
          node={importTarget.node}
          schemaHint={importTarget.schema}
          driver={driver}
          onClose={() => setImportTarget(null)}
          onPreviewTable={() => {
            const target = importTarget;
            setImportTarget(null);
            onOpenRelation(target.node);
          }}
        />
      ) : null}

      {ddlTarget ? (
        <DdlViewerModal
          key={`${databaseName ?? ""}:${ddlTarget.id}`}
          connectionId={connectionId}
          databaseName={databaseName}
          driver={driver}
          node={ddlTarget}
          onClose={() => setDdlTarget(null)}
        />
      ) : null}
    </div>
  );
}

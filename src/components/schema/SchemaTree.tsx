import { useEffect, useMemo, type MouseEvent } from "react";
import type { AppError, ConnectionId, SchemaNodeKind } from "../../bindings";
import { Icon, type IconName } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import {
  filterSchemaNodes,
  useSchemaTreeStore,
} from "../../stores/schemaTree";
import type { SchemaTreeNode } from "../../types/ui";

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

type TreeRowProps = {
  node: SchemaTreeNode;
  depth: number;
  expandedMap: Record<string, boolean>;
  searchActive: boolean;
  columnErrors: Record<string, AppError | null>;
  onToggle: (nodeId: string) => void;
  onRetry: (nodeId: string) => void;
  onOpenRelation: (node: SchemaTreeNode) => void;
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

  return (
    <div>
      <div
        role="treeitem"
        aria-expanded={hasChevron ? showChildren : undefined}
        className="group flex h-[22px] cursor-default items-center gap-1 rounded-[4px] pr-1 text-[12px] hover:bg-[var(--hover)]"
        style={{ paddingLeft: 4 + depth * 12 }}
        onClick={handleRowClick}
        onDoubleClick={handleDoubleClick}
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
        <span className="min-w-0 truncate font-mono text-[11.5px]">{node.name}</span>
        {node.detail ? (
          <span className="min-w-0 truncate text-[10px] text-faint">{node.detail}</span>
        ) : null}
        {node.childrenState === "loading" ? <Spinner className="ml-auto" /> : null}
        {relation && node.childrenState !== "loading" ? (
          <button
            type="button"
            className="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-muted opacity-0 hover:bg-[var(--active)] hover:text-accent group-hover:opacity-100"
            title="Run SELECT * LIMIT 100 in a new query tab"
            aria-label={`Query ${node.name}`}
            onClick={handleQuickOpen}
          >
            <Icon name="play" size={9} />
          </button>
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
            />
          ))
        : null}
    </div>
  );
}

export function SchemaTree({
  connectionId,
  connected,
  onOpenRelation,
}: {
  connectionId: ConnectionId;
  connected: boolean;
  onOpenRelation: (node: SchemaTreeNode) => void;
}) {
  const tree = useSchemaTreeStore((state) => state.trees[connectionId]);
  const loadRoots = useSchemaTreeStore((state) => state.loadRoots);
  const refresh = useSchemaTreeStore((state) => state.refresh);
  const toggleNode = useSchemaTreeStore((state) => state.toggleNode);
  const retryNode = useSchemaTreeStore((state) => state.retryNode);
  const setSearch = useSchemaTreeStore((state) => state.setSearch);

  useEffect(() => {
    if (!connected) return;
    if (!tree || tree.rootsState === "idle") {
      void loadRoots(connectionId);
    }
  }, [connected, connectionId, tree, loadRoots]);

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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-2 pb-1.5">
        <div className="relative min-w-0 flex-1">
          <span className="pointer-events-none absolute left-1.5 top-1/2 -translate-y-1/2 text-faint">
            <Icon name="search" size={11} />
          </span>
          <input
            className="input h-[22px] pl-6 text-[11px]"
            value={search}
            onChange={(event) => setSearch(connectionId, event.target.value)}
            placeholder="Filter schema…"
            spellCheck={false}
          />
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          title="Refresh schema"
          onClick={() => void refresh(connectionId)}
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
              onClick={() => void refresh(connectionId)}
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
                onToggle={(nodeId) => void toggleNode(connectionId, nodeId)}
                onRetry={(nodeId) => void retryNode(connectionId, nodeId)}
                onOpenRelation={onOpenRelation}
              />
            ))
          : null}
        {searchActive && filteredRoots.length === 0 && rootsState === "loaded" ? (
          <div className="px-2 py-2 text-[11px] text-faint">No matches for “{search}”.</div>
        ) : null}
      </div>
    </div>
  );
}

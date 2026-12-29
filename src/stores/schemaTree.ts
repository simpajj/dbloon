import { create } from "zustand";
import type {
  AppError,
  ColumnMeta,
  ConnectionId,
  NodeId,
  RelationInfo,
  SchemaNode,
  SchemaNodeKind,
} from "../bindings";
import * as api from "../api/schema";
import { normalizeAppError } from "../api/invoke";
import type { SchemaTreeNode } from "../types/ui";
import { quoteIdentifier } from "../utils/sql";

export type AutocompleteColumn = {
  label: string;
  type: "property";
  detail: string;
};

export type AutocompleteSchema = {
  [key: string]: AutocompleteColumn[] | AutocompleteSchema;
};

export type ConnectionTreeState = {
  databaseName: string | null;
  roots: SchemaTreeNode[];
  rootsState: "idle" | "loading" | "loaded" | "error";
  rootsError: AppError | null;
  expanded: Record<NodeId, boolean>;
  columnsByNode: Record<NodeId, ColumnMeta[]>;
  columnErrors: Record<NodeId, AppError | null>;
  search: string;
};

const RELATION_KINDS: ReadonlySet<SchemaNodeKind> = new Set([
  "table",
  "view",
  "materializedView",
]);

export function isRelationKind(kind: SchemaNodeKind): boolean {
  return RELATION_KINDS.has(kind);
}

function emptyTree(databaseName: string | null = null): ConnectionTreeState {
  return {
    databaseName,
    roots: [],
    rootsState: "idle",
    rootsError: null,
    expanded: {},
    columnsByNode: {},
    columnErrors: {},
    search: "",
  };
}

function mapSchemaNode(node: SchemaNode): SchemaTreeNode {
  return {
    ...node,
    children: undefined,
    childrenState: "unloaded",
    error: null,
  };
}

function mapSchemaNodes(nodes: SchemaNode[]): SchemaTreeNode[] {
  return nodes.map(mapSchemaNode);
}

function findTreeNode(nodes: SchemaTreeNode[], nodeId: NodeId): SchemaTreeNode | null {
  for (const node of nodes) {
    if (node.id === nodeId) return node;
    if (node.children) {
      const found = findTreeNode(node.children, nodeId);
      if (found) return found;
    }
  }
  return null;
}

function updateTreeNode(
  nodes: SchemaTreeNode[],
  nodeId: NodeId,
  updater: (node: SchemaTreeNode) => SchemaTreeNode,
): SchemaTreeNode[] {
  let changed = false;
  const next = nodes.map((node) => {
    if (node.id === nodeId) {
      changed = true;
      return updater(node);
    }
    if (node.children) {
      const children = updateTreeNode(node.children, nodeId, updater);
      if (children !== node.children) {
        changed = true;
        return { ...node, children };
      }
    }
    return node;
  });
  return changed ? next : nodes;
}

export function filterSchemaNodes(
  nodes: SchemaTreeNode[],
  query: string,
  columnsByNode: Record<NodeId, ColumnMeta[]>,
): SchemaTreeNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return nodes;
  const result: SchemaTreeNode[] = [];
  for (const node of nodes) {
    const childMatches = node.children
      ? filterSchemaNodes(node.children, needle, columnsByNode)
      : [];
    const cachedColumns = columnsByNode[node.id] ?? [];
    const selfMatches =
      node.name.toLowerCase().includes(needle) ||
      (node.detail !== null && node.detail.toLowerCase().includes(needle)) ||
      cachedColumns.some((column) => column.name.toLowerCase().includes(needle));
    if (selfMatches) {
      result.push(node);
    } else if (childMatches.length > 0) {
      result.push({ ...node, children: childMatches });
    }
  }
  return result;
}

export function buildAutocompleteSchema(tree: ConnectionTreeState | undefined): AutocompleteSchema {
  if (!tree) return {};
  const root: AutocompleteSchema = {};
  const flatTables: Record<string, AutocompleteColumn[]> = {};

  const walk = (nodes: SchemaTreeNode[], ancestors: SchemaTreeNode[]): void => {
    for (const node of nodes) {
      if (RELATION_KINDS.has(node.kind)) {
        const columns: AutocompleteColumn[] = (tree.columnsByNode[node.id] ?? []).map(
          (column) => ({
            label: column.name,
            type: "property",
            detail: column.typeName + (column.primaryKey ? " PK" : ""),
          }),
        );
        const qualifier = [...ancestors]
          .reverse()
          .find((ancestor) => ancestor.kind === "schema" || ancestor.kind === "database");
        if (qualifier) {
          const existing = root[qualifier.name];
          const schemaMap: AutocompleteSchema =
            existing && !Array.isArray(existing) ? existing : {};
          schemaMap[node.name] = columns;
          root[qualifier.name] = schemaMap;
        }
        if (!flatTables[node.name]) flatTables[node.name] = columns;
      }
      if (node.children && node.children.length > 0) {
        walk(node.children, [...ancestors, node]);
      }
    }
  };

  walk(tree.roots, []);

  for (const [tableName, columns] of Object.entries(flatTables)) {
    if (!(tableName in root)) {
      root[tableName] = columns;
    }
  }
  return root;
}

export type QualifiedNodeParts = {
  schema: string | null;
  name: string;
};

export function resolveNodeQualifiedParts(
  roots: SchemaTreeNode[],
  nodeId: NodeId,
): QualifiedNodeParts | null {
  const walk = (
    nodes: SchemaTreeNode[],
    ancestors: SchemaTreeNode[],
  ): QualifiedNodeParts | null => {
    for (const node of nodes) {
      if (node.id === nodeId) {
        const qualifier = [...ancestors]
          .reverse()
          .find((ancestor) => ancestor.kind === "schema" || ancestor.kind === "database");
        return { schema: qualifier?.name ?? null, name: node.name };
      }
      if (node.children) {
        const found = walk(node.children, [...ancestors, node]);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(roots, []);
}

function qualifyName(roots: SchemaTreeNode[], nodeId: NodeId): string | null {
  const parts = resolveNodeQualifiedParts(roots, nodeId);
  if (!parts) return null;
  return parts.schema
    ? `${quoteIdentifier(parts.schema)}.${quoteIdentifier(parts.name)}`
    : quoteIdentifier(parts.name);
}

export type SchemaTreeState = {
  trees: Record<ConnectionId, ConnectionTreeState>;

  loadRoots: (
    connectionId: ConnectionId,
    databaseName?: string | null,
  ) => Promise<void>;
  refresh: (
    connectionId: ConnectionId,
    databaseName?: string | null,
  ) => Promise<void>;
  clearConnection: (connectionId: ConnectionId) => void;
  toggleNode: (
    connectionId: ConnectionId,
    nodeId: NodeId,
    databaseName?: string | null,
  ) => Promise<void>;
  retryNode: (
    connectionId: ConnectionId,
    nodeId: NodeId,
    databaseName?: string | null,
  ) => Promise<void>;
  setSearch: (connectionId: ConnectionId, query: string) => void;
  getQualifiedName: (connectionId: ConnectionId, nodeId: NodeId) => string | null;
};

function updateTree(
  state: SchemaTreeState,
  connectionId: ConnectionId,
  updater: (tree: ConnectionTreeState) => ConnectionTreeState,
): Partial<SchemaTreeState> {
  const current = state.trees[connectionId];
  if (!current) return {};
  return {
    trees: {
      ...state.trees,
      [connectionId]: updater(current),
    },
  };
}

// The backend allows only one schema operation per connection at a time (a
// concurrent call returns connectionBusy), so all schema requests are queued
// per connection here.
const schemaQueues = new Map<ConnectionId, Promise<void>>();
const schemaEpochs = new Map<ConnectionId, number>();

function currentEpoch(connectionId: ConnectionId): number {
  return schemaEpochs.get(connectionId) ?? 0;
}

function bumpEpoch(connectionId: ConnectionId): number {
  const next = currentEpoch(connectionId) + 1;
  schemaEpochs.set(connectionId, next);
  return next;
}

function enqueueSchemaOperation<T>(
  connectionId: ConnectionId,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = schemaQueues.get(connectionId) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  schemaQueues.set(connectionId, tail);
  void tail.then(() => {
    if (schemaQueues.get(connectionId) === tail) {
      schemaQueues.delete(connectionId);
    }
  });
  return result;
}

// Relation lookup cache used by inline-edit safety checks. It shares the
// per-connection schema queue because the backend allows one schema operation
// per connection at a time.
const relationInfoCache = new Map<string, RelationInfo>();

function relationCacheKey(
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
  databaseName: string | null,
): string {
  return `${connectionId}\u0000${databaseName ?? ""}\u0000${schema ?? ""}\u0000${name}`;
}

export function invalidateRelationInfoCache(connectionId?: ConnectionId): void {
  if (connectionId === undefined) {
    relationInfoCache.clear();
    return;
  }
  const prefix = `${connectionId}\u0000`;
  for (const key of relationInfoCache.keys()) {
    if (key.startsWith(prefix)) relationInfoCache.delete(key);
  }
}

export async function getRelationInfo(
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
  databaseName: string | null = null,
): Promise<RelationInfo> {
  const key = relationCacheKey(connectionId, schema, name, databaseName);
  const cached = relationInfoCache.get(key);
  if (cached) return cached;
  const info = await enqueueSchemaOperation(connectionId, () =>
    api.schemaGetRelationInfo(connectionId, schema, name, databaseName),
  );
  relationInfoCache.set(key, info);
  return info;
}

export const useSchemaTreeStore = create<SchemaTreeState>((set, get) => ({
  trees: {},

  loadRoots: async (connectionId, databaseName = null) => {
    const existing = get().trees[connectionId];
    if (
      existing?.rootsState === "loading" &&
      existing.databaseName === databaseName
    ) {
      return;
    }
    if (existing && existing.databaseName !== databaseName) {
      bumpEpoch(connectionId);
      invalidateRelationInfoCache(connectionId);
    }
    const epoch = currentEpoch(connectionId);
    const baseTree =
      existing && existing.databaseName === databaseName
        ? existing
        : emptyTree(databaseName);
    set((state) => ({
      trees: {
        ...state.trees,
        [connectionId]: {
          ...baseTree,
          databaseName,
          rootsState: "loading",
          rootsError: null,
        },
      },
    }));
    try {
      const roots = await enqueueSchemaOperation(connectionId, () =>
        api.schemaGetRoots(connectionId, databaseName),
      );
      if (!get().trees[connectionId] || currentEpoch(connectionId) !== epoch) return;
      set((state) =>
        updateTree(state, connectionId, (tree) => ({
          ...tree,
          databaseName,
          roots: mapSchemaNodes(roots),
          rootsState: "loaded",
          rootsError: null,
          expanded: {},
          columnsByNode: {},
          columnErrors: {},
        })),
      );
    } catch (error) {
      const appError = normalizeAppError(error);
      if (!get().trees[connectionId] || currentEpoch(connectionId) !== epoch) return;
      set((state) =>
        updateTree(state, connectionId, (tree) => ({
          ...tree,
          rootsState: "error",
          rootsError: appError,
        })),
      );
    }
  },

  refresh: async (connectionId, databaseName) => {
    const resolvedDatabase =
      databaseName === undefined
        ? (get().trees[connectionId]?.databaseName ?? null)
        : databaseName;
    bumpEpoch(connectionId);
    invalidateRelationInfoCache(connectionId);
    set((state) => ({
      trees: {
        ...state.trees,
        [connectionId]: {
          ...emptyTree(resolvedDatabase),
          roots: [],
          rootsState: "idle",
          rootsError: null,
          expanded: {},
          columnsByNode: {},
          columnErrors: {},
        },
      },
    }));
    await get().loadRoots(connectionId, resolvedDatabase);
  },

  clearConnection: (connectionId) => {
    bumpEpoch(connectionId);
    invalidateRelationInfoCache(connectionId);
    set((state) => {
      if (!state.trees[connectionId]) return {};
      const trees = { ...state.trees };
      delete trees[connectionId];
      return { trees };
    });
  },

  toggleNode: async (connectionId, nodeId, databaseName) => {
    const tree = get().trees[connectionId];
    if (!tree) return;
    const effectiveDatabase =
      databaseName === undefined ? tree.databaseName : databaseName;
    const node = findTreeNode(tree.roots, nodeId);
    if (!node || !node.expandable) return;

    const isExpanded = !!tree.expanded[nodeId];
    if (isExpanded) {
      set((state) =>
        updateTree(state, connectionId, (current) => ({
          ...current,
          expanded: { ...current.expanded, [nodeId]: false },
        })),
      );
      return;
    }

    const originalChildrenState = node.childrenState;
    const needsChildren =
      originalChildrenState === "unloaded" || originalChildrenState === "error";
    const needsColumns =
      isRelationKind(node.kind) && tree.columnsByNode[nodeId] === undefined;

    set((state) =>
      updateTree(state, connectionId, (current) => {
        let roots = current.roots;
        if (needsChildren) {
          roots = updateTreeNode(roots, nodeId, (currentNode) => ({
            ...currentNode,
            childrenState: "loading",
            error: null,
          }));
        }
        return {
          ...current,
          roots,
          expanded: { ...current.expanded, [nodeId]: true },
          columnErrors: needsColumns
            ? { ...current.columnErrors, [nodeId]: null }
            : current.columnErrors,
        };
      }),
    );

    if (!needsChildren && !needsColumns) return;

    const epoch = currentEpoch(connectionId);
    const tasks: Promise<void>[] = [];

    if (needsChildren) {
      const childrenPromise = enqueueSchemaOperation(connectionId, () =>
        api.schemaGetChildren(connectionId, nodeId, effectiveDatabase),
      );
      tasks.push(
        childrenPromise
          .then((children) => {
            if (!get().trees[connectionId] || currentEpoch(connectionId) !== epoch) return;
            set((state) =>
              updateTree(state, connectionId, (current) => ({
                ...current,
                roots: updateTreeNode(current.roots, nodeId, (currentNode) => ({
                  ...currentNode,
                  children: mapSchemaNodes(children),
                  childrenState: "loaded",
                  error: null,
                })),
              })),
            );
          })
          .catch((error: unknown) => {
            const appError = normalizeAppError(error);
            if (!get().trees[connectionId] || currentEpoch(connectionId) !== epoch) return;
            set((state) =>
              updateTree(state, connectionId, (current) => ({
                ...current,
                roots: updateTreeNode(current.roots, nodeId, (currentNode) => ({
                  ...currentNode,
                  childrenState: "error",
                  error: appError,
                })),
              })),
            );
          }),
      );
    }

    if (needsColumns) {
      const columnsPromise = enqueueSchemaOperation(connectionId, () =>
        api.schemaGetColumns(connectionId, nodeId, effectiveDatabase),
      );
      tasks.push(
        columnsPromise
          .then((columns) => {
            if (!get().trees[connectionId] || currentEpoch(connectionId) !== epoch) return;
            set((state) =>
              updateTree(state, connectionId, (current) => ({
                ...current,
                columnsByNode: { ...current.columnsByNode, [nodeId]: columns },
                columnErrors: { ...current.columnErrors, [nodeId]: null },
              })),
            );
          })
          .catch((error: unknown) => {
            const appError = normalizeAppError(error);
            if (!get().trees[connectionId] || currentEpoch(connectionId) !== epoch) return;
            set((state) =>
              updateTree(state, connectionId, (current) => ({
                ...current,
                columnErrors: { ...current.columnErrors, [nodeId]: appError },
              })),
            );
          }),
      );
    }

    await Promise.all(tasks);
  },

  retryNode: async (connectionId, nodeId, databaseName) => {
    set((state) =>
      updateTree(state, connectionId, (current) => ({
        ...current,
        expanded: { ...current.expanded, [nodeId]: false },
        roots: updateTreeNode(current.roots, nodeId, (node) => ({
          ...node,
          childrenState: "unloaded",
          error: null,
        })),
      })),
    );
    await get().toggleNode(connectionId, nodeId, databaseName);
  },

  setSearch: (connectionId, query) => {
    set((state) => {
      const current = state.trees[connectionId] ?? emptyTree();
      return {
        trees: {
          ...state.trees,
          [connectionId]: { ...current, search: query },
        },
      };
    });
  },

  getQualifiedName: (connectionId, nodeId) => {
    const tree = get().trees[connectionId];
    if (!tree) return null;
    return qualifyName(tree.roots, nodeId);
  },
}));

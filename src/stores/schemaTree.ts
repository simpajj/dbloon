import { create } from "zustand";
import type {
  AppError,
  ColumnMeta,
  ConnectionId,
  DbDriver,
  ForeignKeyMeta,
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

export const SELECTED_DATABASE_STORAGE_KEY =
  "dbloon.selectedDatabaseByConnection.v1";

const RELATION_KINDS: ReadonlySet<SchemaNodeKind> = new Set([
  "table",
  "view",
  "materializedView",
]);

export function isRelationKind(kind: SchemaNodeKind): boolean {
  return RELATION_KINDS.has(kind);
}

function normalizeDatabaseName(
  databaseName: string | null | undefined,
): string | null {
  if (databaseName === null || databaseName === undefined) return null;
  const trimmed = databaseName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Composite cache key for one `(connectionId, databaseName)` schema tree. */
export function schemaTreeKey(
  connectionId: ConnectionId,
  databaseName: string | null | undefined,
): string {
  return `${connectionId}\u0000${normalizeDatabaseName(databaseName) ?? ""}`;
}

export function getSchemaTree(
  state: { trees: Record<string, ConnectionTreeState> },
  connectionId: ConnectionId,
  databaseName: string | null | undefined,
): ConnectionTreeState | undefined {
  return state.trees[schemaTreeKey(connectionId, databaseName)];
}

export type ConnectionSchemaTreeEntry = {
  key: string;
  connectionId: ConnectionId;
  databaseName: string | null;
  tree: ConnectionTreeState;
};

/** Returns all cached database trees belonging to one connection. */
export function getConnectionSchemaTrees(
  trees: Record<string, ConnectionTreeState>,
  connectionId: ConnectionId,
): ConnectionSchemaTreeEntry[] {
  const prefix = `${connectionId}\u0000`;
  return Object.entries(trees)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, tree]) => ({
      key,
      connectionId,
      databaseName: tree.databaseName,
      tree,
    }));
}

function loadPersistedSelectedDatabases(): Record<ConnectionId, string> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(SELECTED_DATABASE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<ConnectionId, string> = {};
    for (const [connectionId, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.trim().length > 0) {
        result[connectionId] = value.trim();
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistSelectedDatabases(
  selectedDatabaseByConnection: Record<ConnectionId, string>,
): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(
      SELECTED_DATABASE_STORAGE_KEY,
      JSON.stringify(selectedDatabaseByConnection),
    );
  } catch {
    // Persistence is best-effort; the in-memory selection still works.
  }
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

function sameIdentifier(left: string, right: string, driver: DbDriver): boolean {
  return driver === "sqlite"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * Looks up already-cached column metadata for a relation in one per-database
 * schema tree. Used for lightweight quick-filter column suggestions without
 * issuing extra schema RPCs.
 */
export function findCachedRelationColumns(
  tree: ConnectionTreeState | undefined,
  schema: string | null,
  table: string,
  driver: DbDriver,
): ColumnMeta[] {
  if (!tree) return [];
  let found: ColumnMeta[] = [];
  const walk = (nodes: SchemaTreeNode[], ancestors: SchemaTreeNode[]): void => {
    for (const node of nodes) {
      if (found.length > 0) return;
      if (isRelationKind(node.kind) && sameIdentifier(node.name, table, driver)) {
        const qualifier =
          [...ancestors]
            .reverse()
            .find(
              (ancestor) => ancestor.kind === "schema" || ancestor.kind === "database",
            )?.name ?? null;
        const schemaMatches =
          schema === null ||
          (qualifier !== null && sameIdentifier(qualifier, schema, driver)) ||
          (driver === "sqlite" && qualifier === null);
        if (schemaMatches) {
          const columns = tree.columnsByNode[node.id];
          if (columns && columns.length > 0) {
            found = columns;
            return;
          }
        }
      }
      if (node.children && node.children.length > 0) {
        walk(node.children, [...ancestors, node]);
        if (found.length > 0) return;
      }
    }
  };
  walk(tree.roots, []);
  return found;
}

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
  /** Schema trees keyed by `schemaTreeKey(connectionId, databaseName)`. */
  trees: Record<string, ConnectionTreeState>;
  /** Sidebar-inspected database for each connection (defaults resolved by UI). */
  selectedDatabaseByConnection: Record<ConnectionId, string>;

  loadRoots: (
    connectionId: ConnectionId,
    databaseName?: string | null,
  ) => Promise<void>;
  refresh: (
    connectionId: ConnectionId,
    databaseName?: string | null,
  ) => Promise<void>;
  clearConnection: (connectionId: ConnectionId) => void;
  selectDatabase: (
    connectionId: ConnectionId,
    databaseName: string,
  ) => Promise<void>;
  setSelectedDatabase: (
    connectionId: ConnectionId,
    databaseName: string,
  ) => Promise<void>;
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
  setSearch: (
    connectionId: ConnectionId,
    query: string,
    databaseName?: string | null,
  ) => void;
  getQualifiedName: (
    connectionId: ConnectionId,
    nodeId: NodeId,
    databaseName?: string | null,
  ) => string | null;
};

function resolveActionDatabase(
  state: Pick<SchemaTreeState, "selectedDatabaseByConnection">,
  connectionId: ConnectionId,
  databaseName: string | null | undefined,
): string | null {
  if (databaseName !== undefined) return normalizeDatabaseName(databaseName);
  return normalizeDatabaseName(state.selectedDatabaseByConnection[connectionId]);
}

function updateTreeAtKey(
  state: SchemaTreeState,
  key: string,
  updater: (tree: ConnectionTreeState) => ConnectionTreeState,
): Partial<SchemaTreeState> {
  const current = state.trees[key];
  if (!current) return {};
  return {
    trees: {
      ...state.trees,
      [key]: updater(current),
    },
  };
}

// Schema requests are queued per `(connectionId, databaseName)` tree so the
// frontend never overlaps schema RPCs and can expose a barrier for queries.
const schemaQueues = new Map<string, Promise<void>>();
const schemaEpochs = new Map<string, number>();

function currentEpoch(key: string): number {
  return schemaEpochs.get(key) ?? 0;
}

function bumpEpoch(key: string): number {
  const next = currentEpoch(key) + 1;
  schemaEpochs.set(key, next);
  return next;
}

function enqueueSchemaOperation<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = schemaQueues.get(key) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  schemaQueues.set(key, tail);
  void tail.then(() => {
    if (schemaQueues.get(key) === tail) {
      schemaQueues.delete(key);
    }
  });
  return result;
}

/**
 * Resolves once every schema lookup currently queued/in-flight for the target
 * `(connectionId, databaseName)` has settled. Used before `query_execute` so a
 * sidebar expansion or relation-info lookup cannot overlap a user query.
 */
export async function waitForSchemaOperations(
  connectionId: ConnectionId,
  databaseName: string | null | undefined,
): Promise<void> {
  const key = schemaTreeKey(connectionId, databaseName);
  while (true) {
    const pending = schemaQueues.get(key);
    if (!pending) return;
    await pending.catch(() => undefined);
    if (schemaQueues.get(key) === pending) return;
  }
}

// Relation and foreign-key lookup caches used by inline-edit safety checks,
// FK navigation, and table exports. Entries are keyed by
// `(connectionId, databaseName, schema, relation)` and share the per-database
// schema operation queue.
const relationInfoCache = new Map<string, RelationInfo>();
const foreignKeyCache = new Map<string, ForeignKeyMeta[]>();

function relationCacheKey(
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
  databaseName: string | null,
): string {
  return `${schemaTreeKey(connectionId, databaseName)}\u0000${schema ?? ""}\u0000${name}`;
}

function invalidateCacheByScope<T>(
  cache: Map<string, T>,
  connectionId?: ConnectionId,
  databaseName?: string | null,
): void {
  if (connectionId === undefined) {
    cache.clear();
    return;
  }
  if (databaseName === undefined) {
    const prefix = `${connectionId}\u0000`;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
    return;
  }
  const prefix = `${schemaTreeKey(connectionId, databaseName)}\u0000`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}

export function invalidateRelationInfoCache(
  connectionId?: ConnectionId,
  databaseName?: string | null,
): void {
  invalidateCacheByScope(relationInfoCache, connectionId, databaseName);
  invalidateCacheByScope(foreignKeyCache, connectionId, databaseName);
}

export async function getRelationInfo(
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
  databaseName: string | null = null,
): Promise<RelationInfo> {
  const normalizedDatabase = normalizeDatabaseName(databaseName);
  const key = relationCacheKey(connectionId, schema, name, normalizedDatabase);
  const cached = relationInfoCache.get(key);
  if (cached) return cached;
  const info = await enqueueSchemaOperation(
    schemaTreeKey(connectionId, normalizedDatabase),
    () =>
      api.schemaGetRelationInfo(
        connectionId,
        schema,
        name,
        normalizedDatabase,
      ),
  );
  relationInfoCache.set(key, info);
  return info;
}

export async function getDdl(
  connectionId: ConnectionId,
  nodeId: NodeId,
  databaseName: string | null = null,
): Promise<string> {
  const normalizedDatabase = normalizeDatabaseName(databaseName);
  return enqueueSchemaOperation(
    schemaTreeKey(connectionId, normalizedDatabase),
    () => api.schemaGetDdl(connectionId, nodeId, normalizedDatabase),
  );
}

export async function getForeignKeys(
  connectionId: ConnectionId,
  schema: string | null,
  table: string,
  databaseName: string | null = null,
): Promise<ForeignKeyMeta[]> {
  const normalizedDatabase = normalizeDatabaseName(databaseName);
  const key = relationCacheKey(connectionId, schema, table, normalizedDatabase);
  const cached = foreignKeyCache.get(key);
  if (cached) return cached;
  const foreignKeys = await enqueueSchemaOperation(
    schemaTreeKey(connectionId, normalizedDatabase),
    () =>
      api.schemaGetForeignKeys(
        connectionId,
        schema,
        table,
        normalizedDatabase,
      ),
  );
  foreignKeyCache.set(key, foreignKeys);
  return foreignKeys;
}

export const useSchemaTreeStore = create<SchemaTreeState>((set, get) => ({
  trees: {},
  selectedDatabaseByConnection: loadPersistedSelectedDatabases(),

  loadRoots: async (connectionId, databaseName) => {
    const resolvedDatabase = resolveActionDatabase(
      get(),
      connectionId,
      databaseName,
    );
    const key = schemaTreeKey(connectionId, resolvedDatabase);
    const existing = get().trees[key];
    if (existing?.rootsState === "loading") return;
    if (existing?.rootsState === "loaded") return;

    const epoch = currentEpoch(key);
    const baseTree = existing ?? emptyTree(resolvedDatabase);
    set((state) => ({
      trees: {
        ...state.trees,
        [key]: {
          ...baseTree,
          databaseName: resolvedDatabase,
          rootsState: "loading",
          rootsError: null,
        },
      },
    }));
    try {
      const roots = await enqueueSchemaOperation(key, () =>
        api.schemaGetRoots(connectionId, resolvedDatabase),
      );
      if (currentEpoch(key) !== epoch) return;
      set((state) => {
        const current = state.trees[key];
        if (!current) return {};
        return {
          trees: {
            ...state.trees,
            [key]: {
              ...current,
              databaseName: resolvedDatabase,
              roots: mapSchemaNodes(roots),
              rootsState: "loaded",
              rootsError: null,
              expanded: {},
              columnsByNode: {},
              columnErrors: {},
            },
          },
        };
      });
    } catch (error) {
      const appError = normalizeAppError(error);
      if (currentEpoch(key) !== epoch) return;
      set((state) => {
        const current = state.trees[key];
        if (!current) return {};
        return {
          trees: {
            ...state.trees,
            [key]: {
              ...current,
              rootsState: "error",
              rootsError: appError,
            },
          },
        };
      });
    }
  },

  refresh: async (connectionId, databaseName) => {
    const resolvedDatabase = resolveActionDatabase(
      get(),
      connectionId,
      databaseName,
    );
    const key = schemaTreeKey(connectionId, resolvedDatabase);
    bumpEpoch(key);
    invalidateRelationInfoCache(connectionId, resolvedDatabase);
    set((state) => ({
      trees: {
        ...state.trees,
        [key]: {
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
    const prefix = `${connectionId}\u0000`;
    for (const key of Object.keys(get().trees)) {
      if (key.startsWith(prefix)) bumpEpoch(key);
    }
    invalidateRelationInfoCache(connectionId);
    set((state) => {
      const trees = { ...state.trees };
      let changed = false;
      for (const key of Object.keys(trees)) {
        if (key.startsWith(prefix)) {
          delete trees[key];
          changed = true;
        }
      }
      return changed ? { trees } : {};
    });
  },

  selectDatabase: async (connectionId, databaseName) => {
    const resolvedDatabase = normalizeDatabaseName(databaseName);
    if (resolvedDatabase === null) return;
    set((state) => {
      if (state.selectedDatabaseByConnection[connectionId] === resolvedDatabase) {
        return {};
      }
      const selectedDatabaseByConnection = {
        ...state.selectedDatabaseByConnection,
        [connectionId]: resolvedDatabase,
      };
      persistSelectedDatabases(selectedDatabaseByConnection);
      return { selectedDatabaseByConnection };
    });
    const existing =
      get().trees[schemaTreeKey(connectionId, resolvedDatabase)];
    if (!existing || existing.rootsState === "idle") {
      await get().loadRoots(connectionId, resolvedDatabase);
    }
  },

  setSelectedDatabase: (connectionId, databaseName) =>
    get().selectDatabase(connectionId, databaseName),

  toggleNode: async (connectionId, nodeId, databaseName) => {
    const resolvedDatabase = resolveActionDatabase(
      get(),
      connectionId,
      databaseName,
    );
    const key = schemaTreeKey(connectionId, resolvedDatabase);
    const tree = get().trees[key];
    if (!tree) return;
    const node = findTreeNode(tree.roots, nodeId);
    if (!node || !node.expandable) return;

    const isExpanded = !!tree.expanded[nodeId];
    if (isExpanded) {
      set((state) =>
        updateTreeAtKey(state, key, (current) => ({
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
      updateTreeAtKey(state, key, (current) => {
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

    const epoch = currentEpoch(key);
    const tasks: Promise<void>[] = [];

    if (needsChildren) {
      const childrenPromise = enqueueSchemaOperation(key, () =>
        api.schemaGetChildren(connectionId, nodeId, resolvedDatabase),
      );
      tasks.push(
        childrenPromise
          .then((children) => {
            if (currentEpoch(key) !== epoch) return;
            set((state) =>
              updateTreeAtKey(state, key, (current) => ({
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
            if (currentEpoch(key) !== epoch) return;
            set((state) =>
              updateTreeAtKey(state, key, (current) => ({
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
      const columnsPromise = enqueueSchemaOperation(key, () =>
        api.schemaGetColumns(connectionId, nodeId, resolvedDatabase),
      );
      tasks.push(
        columnsPromise
          .then((columns) => {
            if (currentEpoch(key) !== epoch) return;
            set((state) =>
              updateTreeAtKey(state, key, (current) => ({
                ...current,
                columnsByNode: { ...current.columnsByNode, [nodeId]: columns },
                columnErrors: { ...current.columnErrors, [nodeId]: null },
              })),
            );
          })
          .catch((error: unknown) => {
            const appError = normalizeAppError(error);
            if (currentEpoch(key) !== epoch) return;
            set((state) =>
              updateTreeAtKey(state, key, (current) => ({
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
    const resolvedDatabase = resolveActionDatabase(
      get(),
      connectionId,
      databaseName,
    );
    const key = schemaTreeKey(connectionId, resolvedDatabase);
    set((state) =>
      updateTreeAtKey(state, key, (current) => ({
        ...current,
        expanded: { ...current.expanded, [nodeId]: false },
        roots: updateTreeNode(current.roots, nodeId, (node) => ({
          ...node,
          childrenState: "unloaded",
          error: null,
        })),
      })),
    );
    await get().toggleNode(connectionId, nodeId, resolvedDatabase);
  },

  setSearch: (connectionId, query, databaseName) => {
    const resolvedDatabase = resolveActionDatabase(
      get(),
      connectionId,
      databaseName,
    );
    const key = schemaTreeKey(connectionId, resolvedDatabase);
    set((state) => {
      const current = state.trees[key] ?? emptyTree(resolvedDatabase);
      return {
        trees: {
          ...state.trees,
          [key]: { ...current, databaseName: resolvedDatabase, search: query },
        },
      };
    });
  },

  getQualifiedName: (connectionId, nodeId, databaseName) => {
    const resolvedDatabase = resolveActionDatabase(
      get(),
      connectionId,
      databaseName,
    );
    const tree = get().trees[schemaTreeKey(connectionId, resolvedDatabase)];
    if (!tree) return null;
    return qualifyName(tree.roots, nodeId);
  },
}));

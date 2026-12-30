import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ColumnMeta,
  ForeignKeyMeta,
  RelationInfo,
  SchemaNode,
} from "../bindings";

const mocks = vi.hoisted(() => ({
  schemaGetRoots: vi.fn(),
  schemaGetChildren: vi.fn(),
  schemaGetColumns: vi.fn(),
  schemaGetDdl: vi.fn(),
  schemaGetRelationInfo: vi.fn(),
  schemaGetForeignKeys: vi.fn(),
}));

vi.mock("../api/schema", () => ({
  schemaGetRoots: mocks.schemaGetRoots,
  schemaGetChildren: mocks.schemaGetChildren,
  schemaGetColumns: mocks.schemaGetColumns,
  schemaGetDdl: mocks.schemaGetDdl,
  schemaGetRelationInfo: mocks.schemaGetRelationInfo,
  schemaGetForeignKeys: mocks.schemaGetForeignKeys,
}));

import {
  SELECTED_DATABASE_STORAGE_KEY,
  getConnectionSchemaTrees,
  getDdl,
  getForeignKeys,
  getRelationInfo,
  getSchemaTree,
  invalidateRelationInfoCache,
  schemaTreeKey,
  useSchemaTreeStore,
  waitForSchemaOperations,
} from "./schemaTree";

function schemaNode(
  id: string,
  kind: SchemaNode["kind"],
  name: string,
): SchemaNode {
  return {
    id,
    parentId: null,
    kind,
    name,
    detail: null,
    expandable: true,
  };
}

function column(name: string): ColumnMeta {
  return {
    name,
    typeName: "text",
    typeOid: null,
    nullable: true,
    primaryKey: false,
  };
}

function relationInfo(name: string, columnName: string): RelationInfo {
  return {
    schema: "public",
    name,
    kind: "table",
    columns: [column(columnName)],
  };
}

function foreignKey(columnName: string, referencedTable: string): ForeignKeyMeta {
  return {
    column: columnName,
    referencedSchema: "public",
    referencedTable,
    referencedColumn: "id",
    constraintName: `${columnName}_fkey`,
  };
}

describe("per-(connectionId, database) schema tree store", () => {
  beforeEach(() => {
    mocks.schemaGetRoots.mockReset();
    mocks.schemaGetChildren.mockReset();
    mocks.schemaGetColumns.mockReset();
    mocks.schemaGetDdl.mockReset();
    mocks.schemaGetRelationInfo.mockReset();
    mocks.schemaGetForeignKeys.mockReset();
    useSchemaTreeStore.setState({ trees: {}, selectedDatabaseByConnection: {} });
    invalidateRelationInfoCache();
  });

  it("isolates cached trees by connection and database and switches instantly when cached", async () => {
    mocks.schemaGetRoots.mockImplementation(
      async (_connectionId: string, databaseName: string | null) => [
        schemaNode(`schema-${databaseName}`, "schema", `schema_${databaseName}`),
      ],
    );

    await useSchemaTreeStore.getState().selectDatabase("conn-a", "billing");
    await useSchemaTreeStore.getState().selectDatabase("conn-a", "analytics");
    await useSchemaTreeStore.getState().selectDatabase("conn-b", "billing");

    expect(mocks.schemaGetRoots.mock.calls).toEqual([
      ["conn-a", "billing"],
      ["conn-a", "analytics"],
      ["conn-b", "billing"],
    ]);

    const state = useSchemaTreeStore.getState();
    const billingA = getSchemaTree(state, "conn-a", "billing");
    const analyticsA = getSchemaTree(state, "conn-a", "analytics");
    const billingB = getSchemaTree(state, "conn-b", "billing");

    expect(billingA?.roots.map((node) => node.name)).toEqual(["schema_billing"]);
    expect(analyticsA?.roots.map((node) => node.name)).toEqual([
      "schema_analytics",
    ]);
    expect(billingB?.roots.map((node) => node.name)).toEqual(["schema_billing"]);
    expect(state.trees[schemaTreeKey("conn-a", "billing")]).toBe(billingA);
    expect(state.trees[schemaTreeKey("conn-b", "billing")]).not.toBe(billingA);

    const entriesA = getConnectionSchemaTrees(state.trees, "conn-a");
    expect(entriesA.map((entry) => entry.databaseName).sort()).toEqual([
      "analytics",
      "billing",
    ]);

    expect(state.selectedDatabaseByConnection).toEqual({
      "conn-a": "analytics",
      "conn-b": "billing",
    });

    // Switching back to a cached database selects it without re-fetching roots.
    await useSchemaTreeStore.getState().selectDatabase("conn-a", "billing");
    expect(mocks.schemaGetRoots).toHaveBeenCalledTimes(3);
    expect(useSchemaTreeStore.getState().selectedDatabaseByConnection["conn-a"]).toBe(
      "billing",
    );
    expect(getSchemaTree(useSchemaTreeStore.getState(), "conn-a", "billing")).toBe(
      billingA,
    );

    // Omitting the database resolves to the selected sidebar database and hits cache.
    await useSchemaTreeStore.getState().loadRoots("conn-a");
    expect(mocks.schemaGetRoots).toHaveBeenCalledTimes(3);
  });

  it("keeps columns, searches, and relation metadata isolated per database", async () => {
    mocks.schemaGetRoots.mockResolvedValue([
      schemaNode("rel-1", "table", "invoices"),
    ]);
    mocks.schemaGetChildren.mockResolvedValue([]);
    mocks.schemaGetColumns.mockImplementation(
      async (_connectionId: string, _nodeId: string, databaseName: string | null) => [
        column(`${databaseName}_col`),
      ],
    );
    mocks.schemaGetRelationInfo.mockImplementation(
      async (
        _connectionId: string,
        _schema: string | null,
        name: string,
        databaseName: string | null,
      ) => relationInfo(name, `${databaseName}_id`),
    );

    const store = useSchemaTreeStore.getState();
    await store.loadRoots("conn-iso", "billing");
    await store.loadRoots("conn-iso", "analytics");

    await useSchemaTreeStore
      .getState()
      .toggleNode("conn-iso", "rel-1", "billing");
    await useSchemaTreeStore
      .getState()
      .toggleNode("conn-iso", "rel-1", "analytics");

    expect(mocks.schemaGetChildren.mock.calls).toEqual([
      ["conn-iso", "rel-1", "billing"],
      ["conn-iso", "rel-1", "analytics"],
    ]);
    expect(mocks.schemaGetColumns.mock.calls).toEqual([
      ["conn-iso", "rel-1", "billing"],
      ["conn-iso", "rel-1", "analytics"],
    ]);

    const state = useSchemaTreeStore.getState();
    expect(
      getSchemaTree(state, "conn-iso", "billing")?.columnsByNode["rel-1"],
    ).toEqual([column("billing_col")]);
    expect(
      getSchemaTree(state, "conn-iso", "analytics")?.columnsByNode["rel-1"],
    ).toEqual([column("analytics_col")]);

    useSchemaTreeStore.getState().setSearch("conn-iso", "invoice", "billing");
    expect(getSchemaTree(useSchemaTreeStore.getState(), "conn-iso", "billing")?.search).toBe(
      "invoice",
    );
    expect(
      getSchemaTree(useSchemaTreeStore.getState(), "conn-iso", "analytics")?.search,
    ).toBe("");

    const billingInfo = await getRelationInfo(
      "conn-iso",
      "public",
      "invoices",
      "billing",
    );
    const analyticsInfo = await getRelationInfo(
      "conn-iso",
      "public",
      "invoices",
      "analytics",
    );
    expect(billingInfo.columns[0].name).toBe("billing_id");
    expect(analyticsInfo.columns[0].name).toBe("analytics_id");
    expect(mocks.schemaGetRelationInfo).toHaveBeenCalledTimes(2);

    // Cached per database.
    await getRelationInfo("conn-iso", "public", "invoices", "billing");
    expect(mocks.schemaGetRelationInfo).toHaveBeenCalledTimes(2);

    // Refreshing one database invalidates its relation cache without affecting the other.
    mocks.schemaGetRoots.mockResolvedValue([
      schemaNode("rel-2", "table", "invoices"),
    ]);
    await useSchemaTreeStore.getState().refresh("conn-iso", "billing");
    expect(mocks.schemaGetRelationInfo).toHaveBeenCalledTimes(2);
    const refreshed = await getRelationInfo(
      "conn-iso",
      "public",
      "invoices",
      "billing",
    );
    expect(refreshed.columns[0].name).toBe("billing_id");
    expect(mocks.schemaGetRelationInfo).toHaveBeenCalledTimes(3);
    await getRelationInfo("conn-iso", "public", "invoices", "analytics");
    expect(mocks.schemaGetRelationInfo).toHaveBeenCalledTimes(3);
  });

  it("caches foreign keys per connection, database, schema, and table", async () => {
    mocks.schemaGetForeignKeys.mockImplementation(
      async (
        _connectionId: string,
        _schema: string | null,
        table: string,
        databaseName: string | null,
      ) => [foreignKey(`user_${table}`, `${databaseName}_users`)],
    );

    const billing = await getForeignKeys(
      "conn-fk",
      "public",
      "invoices",
      "billing",
    );
    expect(billing[0].referencedTable).toBe("billing_users");
    expect(mocks.schemaGetForeignKeys).toHaveBeenCalledTimes(1);

    // Cached per (connection, database, schema, table).
    await getForeignKeys("conn-fk", "public", "invoices", "billing");
    expect(mocks.schemaGetForeignKeys).toHaveBeenCalledTimes(1);

    const analytics = await getForeignKeys(
      "conn-fk",
      "public",
      "invoices",
      "analytics",
    );
    expect(analytics[0].referencedTable).toBe("analytics_users");
    expect(mocks.schemaGetForeignKeys).toHaveBeenCalledTimes(2);

    const otherSchema = await getForeignKeys(
      "conn-fk",
      "audit",
      "invoices",
      "billing",
    );
    expect(otherSchema[0].referencedTable).toBe("billing_users");
    expect(mocks.schemaGetForeignKeys).toHaveBeenCalledTimes(3);

    // Refreshing one database invalidates FK metadata for that database only.
    mocks.schemaGetRoots.mockResolvedValue([]);
    await useSchemaTreeStore.getState().refresh("conn-fk", "billing");
    await getForeignKeys("conn-fk", "public", "invoices", "billing");
    expect(mocks.schemaGetForeignKeys).toHaveBeenCalledTimes(4);
    await getForeignKeys("conn-fk", "public", "invoices", "analytics");
    expect(mocks.schemaGetForeignKeys).toHaveBeenCalledTimes(4);
  });

  it("forwards DDL lookups with the target database", async () => {
    mocks.schemaGetDdl.mockImplementation(
      async (_connectionId: string, nodeId: string, databaseName: string | null) =>
        `-- ${nodeId} ${databaseName ?? "default"}`,
    );

    const billing = await getDdl("conn-ddl", "node-1", "billing");
    expect(billing).toBe("-- node-1 billing");
    expect(mocks.schemaGetDdl).toHaveBeenCalledWith(
      "conn-ddl",
      "node-1",
      "billing",
    );

    const fallback = await getDdl("conn-ddl", "node-2", null);
    expect(fallback).toBe("-- node-2 default");
    expect(mocks.schemaGetDdl).toHaveBeenLastCalledWith(
      "conn-ddl",
      "node-2",
      null,
    );
  });

  it("waits for queued schema lookups and relation-info calls on the same database", async () => {
    let releaseRoots!: (nodes: SchemaNode[]) => void;
    mocks.schemaGetRoots.mockImplementation(
      () =>
        new Promise<SchemaNode[]>((resolve) => {
          releaseRoots = resolve;
        }),
    );

    const loading = useSchemaTreeStore
      .getState()
      .loadRoots("conn-wait", "billing");
    let rootsWaited = false;
    const rootsBarrier = waitForSchemaOperations("conn-wait", "billing").then(() => {
      rootsWaited = true;
    });
    await Promise.resolve();
    expect(rootsWaited).toBe(false);
    releaseRoots([schemaNode("schema-1", "schema", "public")]);
    await loading;
    await rootsBarrier;
    expect(rootsWaited).toBe(true);

    let releaseRelation!: (info: RelationInfo) => void;
    mocks.schemaGetRelationInfo.mockImplementation(
      () =>
        new Promise<RelationInfo>((resolve) => {
          releaseRelation = resolve;
        }),
    );
    const relationPromise = getRelationInfo(
      "conn-wait",
      "public",
      "invoices",
      "billing",
    );
    let relationWaited = false;
    const relationBarrier = waitForSchemaOperations("conn-wait", "billing").then(() => {
      relationWaited = true;
    });
    await Promise.resolve();
    expect(relationWaited).toBe(false);
    releaseRelation(relationInfo("invoices", "id"));
    await relationPromise;
    await relationBarrier;
    expect(relationWaited).toBe(true);

    // Schema work on a different database does not block this barrier.
    let releaseOther!: (nodes: SchemaNode[]) => void;
    mocks.schemaGetRoots.mockImplementationOnce(
      () =>
        new Promise<SchemaNode[]>((resolve) => {
          releaseOther = resolve;
        }),
    );
    const otherLoading = useSchemaTreeStore
      .getState()
      .loadRoots("conn-wait", "analytics");
    await waitForSchemaOperations("conn-wait", "billing");
    releaseOther([]);
    await otherLoading;
  });

  it("persists selectedDatabaseByConnection in local state", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => storage.clear(),
    });
    mocks.schemaGetRoots.mockResolvedValue([]);

    try {
      await useSchemaTreeStore
        .getState()
        .selectDatabase("conn-persist", "billing");
      expect(
        JSON.parse(storage.get(SELECTED_DATABASE_STORAGE_KEY) ?? "{}"),
      ).toEqual({ "conn-persist": "billing" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

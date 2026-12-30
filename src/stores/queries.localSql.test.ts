import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CellValue, ColumnMeta, LocalQueryResult, QueryBatch } from "../bindings";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  query: vi.fn(),
  drop: vi.fn(),
}));

vi.mock("../api/localResults", () => ({
  resultSnapshotCreate: mocks.create,
  resultSnapshotQuery: mocks.query,
  resultSnapshotDrop: mocks.drop,
}));

import {
  DEFAULT_LOCAL_SQL,
  runLocalSqlQuery,
  useQueriesStore,
} from "./queries";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });

const columns: ColumnMeta[] = [
  { name: "id", typeName: "int8", typeOid: null, nullable: false, primaryKey: true },
  { name: "dept", typeName: "text", typeOid: null, nullable: true, primaryKey: false },
];

function seedResultTab(): string {
  const tabId = useQueriesStore.getState().createTab("conn-1", "SELECT * FROM people");
  const batch: QueryBatch = {
    queryId: "q1",
    batchIndex: 0,
    rows: [
      [i64("1"), text("eng")],
      [i64("2"), text("ops")],
    ],
  };
  useQueriesStore.setState((state) => ({
    tabs: state.tabs.map((tab) =>
      tab.id === tabId
        ? {
            ...tab,
            columns,
            batches: [batch],
            rowCount: 2,
            queryId: "q1",
            lastExecutedSql: "SELECT * FROM people",
          }
        : tab,
    ),
  }));
  return tabId;
}

describe("Local SQL result snapshots in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
    mocks.create.mockReset();
    mocks.query.mockReset();
    mocks.drop.mockReset();
    mocks.create.mockResolvedValue(undefined);
    mocks.drop.mockResolvedValue(undefined);
  });

  it("lazily creates a snapshot on open, runs local SQL, resets, and drops on close", async () => {
    mocks.query.mockResolvedValue({
      columns: [{ ...columns[0], name: "dept" }],
      rows: [[text("eng")]],
      durationMs: 2,
      truncated: false,
    } satisfies LocalQueryResult);
    const tabId = seedResultTab();

    // Zero backend work until the user opens Local SQL.
    expect(mocks.create).not.toHaveBeenCalled();

    useQueriesStore.getState().openLocalSql(tabId);
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.localSql.open).toBe(true);
    expect(tab?.localSql.sql).toBe(DEFAULT_LOCAL_SQL);
    await vi.waitFor(() => {
      expect(
        useQueriesStore.getState().tabs.find((item) => item.id === tabId)
          ?.localSql.snapshotVersion,
      ).toBe(0);
    });
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith(
      tabId,
      columns,
      [
        [i64("1"), text("eng")],
        [i64("2"), text("ops")],
      ],
    );

    useQueriesStore
      .getState()
      .setLocalSqlText(tabId, "SELECT dept FROM results ORDER BY dept");
    await runLocalSqlQuery(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.localSql.result?.rows).toEqual([[text("eng")]]);
    expect(tab?.localSql.running).toBe(false);
    // The same result version reuses the existing snapshot.
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.query).toHaveBeenCalledWith(
      tabId,
      "SELECT dept FROM results ORDER BY dept",
      null,
    );

    // Reset restores the remote rows without re-querying and keeps the snapshot.
    useQueriesStore.getState().resetLocalResult(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.localSql.result).toBeNull();
    expect(mocks.drop).not.toHaveBeenCalled();

    useQueriesStore.getState().closeLocalSql(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.localSql.open).toBe(false);
    expect(tab?.localSql.snapshotVersion).toBeNull();
    expect(mocks.drop).toHaveBeenCalledWith(tabId);
  });

  it("drops the snapshot when a fresh remote query starts and on tab close", async () => {
    const tabId = seedResultTab();
    useQueriesStore.getState().openLocalSql(tabId);
    await vi.waitFor(() => {
      expect(
        useQueriesStore.getState().tabs.find((item) => item.id === tabId)
          ?.localSql.snapshotVersion,
      ).toBe(0);
    });

    const started = useQueriesStore.getState().beginQuery(tabId, "SELECT 2");
    expect(started).not.toBeNull();
    expect(mocks.drop).toHaveBeenCalledWith(tabId);
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.resultVersion).toBe(1);
    expect(tab?.localSql.open).toBe(false);
    expect(tab?.localSql.snapshotVersion).toBeNull();
    expect(tab?.localSql.result).toBeNull();

    // Simulate the new remote result set and open Local SQL again.
    const batch: QueryBatch = {
      queryId: started!.queryId,
      batchIndex: 0,
      rows: [[i64("9"), text("new")]],
    };
    useQueriesStore.setState((state) => ({
      tabs: state.tabs.map((item) =>
        item.id === tabId
          ? { ...item, running: false, columns, batches: [batch], rowCount: 1 }
          : item,
      ),
    }));
    useQueriesStore.getState().openLocalSql(tabId);
    await vi.waitFor(() => {
      expect(
        useQueriesStore.getState().tabs.find((item) => item.id === tabId)
          ?.localSql.snapshotVersion,
      ).toBe(1);
    });
    expect(mocks.create).toHaveBeenCalledTimes(2);

    mocks.drop.mockClear();
    useQueriesStore.getState().closeTab(tabId);
    expect(mocks.drop).toHaveBeenCalledWith(tabId);
  });
});

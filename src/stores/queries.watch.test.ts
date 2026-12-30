import { beforeEach, describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta, QueryBatch, QueryStats } from "../bindings";
import { useQueriesStore } from "./queries";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });

const columns: ColumnMeta[] = [
  { name: "id", typeName: "int8", typeOid: null, nullable: false, primaryKey: true },
  { name: "name", typeName: "text", typeOid: null, nullable: true, primaryKey: false },
];

function stats(rowsReturned: number): QueryStats {
  return {
    queryId: "watch-q",
    rowsReturned,
    rowsAffected: null,
    durationMs: 1,
    canceled: false,
    truncated: false,
    rowCap: 10_000,
  };
}

function seedTab(sql: string): string {
  const tabId = useQueriesStore.getState().createTab("conn-1", sql);
  const batch: QueryBatch = {
    queryId: "q1",
    batchIndex: 0,
    rows: [
      [i64("1"), text("Alice")],
      [i64("2"), text("Bob")],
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
            lastExecutedSql: sql,
            lastQueryParams: null,
            stats: stats(2),
          }
        : tab,
    ),
  }));
  return tabId;
}

describe("Watch mode state in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("only enables for read-only queries and tracks interval/pause state", () => {
    const mutatingTab = seedTab("UPDATE users SET name = 'x'");
    expect(useQueriesStore.getState().setWatchEnabled(mutatingTab, true)).toBe(false);
    expect(
      useQueriesStore.getState().tabs.find((tab) => tab.id === mutatingTab)?.watch.enabled,
    ).toBe(false);

    const selectTab = seedTab("SELECT id, name FROM users");
    expect(useQueriesStore.getState().setWatchEnabled(selectTab, true)).toBe(true);
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === selectTab);
    expect(tab?.watch.enabled).toBe(true);
    expect(tab?.watch.intervalMs).toBe(2000);

    useQueriesStore.getState().setWatchInterval(selectTab, 5000);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === selectTab);
    expect(tab?.watch.intervalMs).toBe(5000);

    useQueriesStore.getState().pauseWatch(selectTab, "connection lost");
    tab = useQueriesStore.getState().tabs.find((item) => item.id === selectTab);
    expect(tab?.watch.enabled).toBe(true);
    expect(tab?.watch.pausedReason).toBe("connection lost");

    useQueriesStore.getState().setWatchEnabled(selectTab, false);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === selectTab);
    expect(tab?.watch.enabled).toBe(false);
    expect(tab?.watch.pausedReason).toBeNull();
  });

  it("applies refreshed rows atomically, preserves context, and expires highlights", () => {
    const tabId = seedTab("SELECT id, name FROM users");
    useQueriesStore.getState().setWatchEnabled(tabId, true);
    const before = useQueriesStore.getState().tabs.find((tab) => tab.id === tabId)!;

    const nextRows: CellValue[][] = [
      [i64("2"), text("Bob-updated")],
      [i64("1"), text("Alice")],
      [i64("3"), text("Carol")],
    ];
    const highlights = useQueriesStore.getState().applyWatchResult(tabId, {
      columns: columns.map((column) => ({ ...column })),
      rows: nextRows,
      stats: stats(3),
      baseResultVersion: before.resultVersion,
      pkIndices: [0],
      completedAt: 1234,
    });

    expect(highlights).not.toBeNull();
    expect(Array.from(highlights!.changedCells)).toEqual(["0:1"]);
    expect(Array.from(highlights!.addedRows)).toEqual([2]);
    expect(highlights!.removedCount).toBe(0);

    const applied = useQueriesStore.getState().tabs.find((tab) => tab.id === tabId)!;
    // Same queryId/columns reference keeps grid sort/selection/scroll intact.
    expect(applied.queryId).toBe("q1");
    expect(applied.columns).toBe(before.columns);
    expect(applied.batches[0].rows).toBe(nextRows);
    expect(applied.resultVersion).toBe(before.resultVersion + 1);
    expect(applied.watch.lastTickAt).toBe(1234);
    expect(applied.watchHighlights).toBe(highlights);

    // Stale refreshes are discarded.
    expect(
      useQueriesStore.getState().applyWatchResult(tabId, {
        columns,
        rows: nextRows,
        stats: stats(3),
        baseResultVersion: before.resultVersion,
        pkIndices: [0],
      }),
    ).toBeNull();
    expect(
      useQueriesStore.getState().tabs.find((tab) => tab.id === tabId)?.watchHighlights,
    ).toBe(highlights);

    useQueriesStore.getState().clearWatchHighlights(tabId, highlights!.generation);
    expect(
      useQueriesStore.getState().tabs.find((tab) => tab.id === tabId)?.watchHighlights,
    ).toBeNull();
  });
});

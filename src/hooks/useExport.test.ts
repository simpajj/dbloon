import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryExportResult } from "../bindings";

const mocks = vi.hoisted(() => ({
  choose: vi.fn(),
  queryExport: vi.fn(),
  queryCancel: vi.fn(),
}));

vi.mock("../api/export", () => ({
  chooseExportDestination: mocks.choose,
  queryExport: mocks.queryExport,
}));

vi.mock("../api/query", () => ({
  queryCancel: mocks.queryCancel,
}));

import { useQueriesStore } from "../stores/queries";
import { cancelQueryExport, runQueryExport } from "./useExport";

function makeExportResult(overrides: Partial<QueryExportResult> = {}): QueryExportResult {
  return {
    queryId: "q-1",
    format: "csv",
    destinationPath: "/tmp/out.csv",
    rowsExported: 12,
    bytesWritten: 128,
    durationMs: 4,
    canceled: false,
    ...overrides,
  };
}

function createTabWithSql(): string {
  const tabId = useQueriesStore.getState().createTab("conn-1");
  useQueriesStore.setState((state) => ({
    tabs: state.tabs.map((tab) =>
      tab.id === tabId
        ? {
            ...tab,
            lastExecutedSql: "SELECT 1",
            columns: [
              {
                name: "x",
                typeName: "INTEGER",
                typeOid: null,
                nullable: null,
                primaryKey: false,
              },
            ],
          }
        : tab,
    ),
  }));
  return tabId;
}

describe("query export hook functions", () => {
  beforeEach(() => {
    mocks.choose.mockReset();
    mocks.queryExport.mockReset();
    mocks.queryCancel.mockReset();
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("opens the save dialog and tracks a successful export", async () => {
    const tabId = createTabWithSql();
    mocks.choose.mockResolvedValue("/tmp/out.csv");
    mocks.queryExport.mockImplementation(async (args: { queryId: string }) =>
      makeExportResult({ queryId: args.queryId }),
    );

    await runQueryExport(tabId, "csv");

    expect(mocks.choose).toHaveBeenCalledWith("csv");
    const call = mocks.queryExport.mock.calls[0][0] as {
      connectionId: string;
      sql: string;
      format: string;
      destinationPath: string;
      queryId: string;
    };
    expect(call.connectionId).toBe("conn-1");
    expect(call.sql).toBe("SELECT 1");
    expect(call.format).toBe("csv");
    expect(call.destinationPath).toBe("/tmp/out.csv");
    expect(call.queryId).toBeTruthy();

    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.exportState?.running).toBe(false);
    expect(tab?.exportState?.error).toBeNull();
    expect(tab?.exportState?.result?.rowsExported).toBe(12);
  });

  it("does nothing when the save dialog is cancelled", async () => {
    const tabId = createTabWithSql();
    mocks.choose.mockResolvedValue(null);

    await runQueryExport(tabId, "json");

    expect(mocks.queryExport).not.toHaveBeenCalled();
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.exportState).toBeNull();
  });

  it("reports backend failures in the export status", async () => {
    const tabId = createTabWithSql();
    mocks.choose.mockResolvedValue("/tmp/out.csv");
    mocks.queryExport.mockRejectedValue({
      code: "storageFailed",
      message: "disk full",
    });

    await runQueryExport(tabId, "csv");

    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.exportState?.running).toBe(false);
    expect(tab?.exportState?.error?.code).toBe("storageFailed");
    expect(tab?.exportState?.error?.message).toBe("disk full");
  });

  it("cancels an in-flight export via query_cancel", async () => {
    const tabId = createTabWithSql();
    mocks.choose.mockResolvedValue("/tmp/out.jsonl");
    let resolveExport!: (result: QueryExportResult) => void;
    mocks.queryExport.mockImplementation(
      (args: { queryId: string }) =>
        new Promise<QueryExportResult>((resolve) => {
          resolveExport = (result) => resolve({ ...result, queryId: args.queryId });
        }),
    );
    mocks.queryCancel.mockResolvedValue(true);

    const run = runQueryExport(tabId, "jsonl");
    // Let the dialog promise resolve and the export start.
    await Promise.resolve();
    await Promise.resolve();

    const runningTab = useQueriesStore
      .getState()
      .tabs.find((item) => item.id === tabId);
    const queryId = runningTab?.exportState?.queryId;
    expect(queryId).toBeTruthy();
    expect(runningTab?.exportState?.running).toBe(true);

    await cancelQueryExport(tabId);
    expect(mocks.queryCancel).toHaveBeenCalledWith(queryId);
    expect(
      useQueriesStore.getState().tabs.find((item) => item.id === tabId)?.exportState
        ?.canceling,
    ).toBe(true);

    resolveExport(
      makeExportResult({
        queryId: queryId ?? "",
        format: "jsonl",
        canceled: true,
        rowsExported: 0,
        bytesWritten: 0,
      }),
    );
    await run;

    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.exportState?.running).toBe(false);
    expect(tab?.exportState?.result?.canceled).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryExportResult } from "../bindings";

const mocks = vi.hoisted(() => ({
  queryExport: vi.fn(),
  queryCancel: vi.fn(),
}));

vi.mock("../api/export", () => ({
  queryExport: mocks.queryExport,
}));

vi.mock("../api/query", () => ({
  queryCancel: mocks.queryCancel,
}));

import { useTableExportsStore } from "../stores/tableExports";
import { cancelTableExport, runTableExport } from "./useTableExport";

function makeExportResult(
  overrides: Partial<QueryExportResult> = {},
): QueryExportResult {
  return {
    queryId: "q-1",
    format: "csv",
    destinationPath: "/tmp/users.csv",
    rowsExported: 42,
    bytesWritten: 1024,
    durationMs: 4,
    canceled: false,
    ...overrides,
  };
}

const args = {
  connectionId: "conn-1",
  tableName: "users",
  format: "csv" as const,
  sql: 'SELECT "id"\nFROM "public"."users"',
  destinationPath: "/tmp/users.csv",
};

describe("full table export tracking", () => {
  beforeEach(() => {
    mocks.queryExport.mockReset();
    mocks.queryCancel.mockReset();
    useTableExportsStore.setState({ jobs: [] });
  });

  it("tracks a successful table export with the generated query id", async () => {
    mocks.queryExport.mockImplementation(
      async (call: { queryId: string; destinationPath: string }) =>
        makeExportResult({
          queryId: call.queryId,
          destinationPath: call.destinationPath,
        }),
    );

    await runTableExport(args);

    const call = mocks.queryExport.mock.calls[0][0] as {
      connectionId: string;
      sql: string;
      format: string;
      destinationPath: string;
      queryId: string;
    };
    expect(call.connectionId).toBe("conn-1");
    expect(call.sql).toBe(args.sql);
    expect(call.format).toBe("csv");
    expect(call.destinationPath).toBe("/tmp/users.csv");
    expect(call.queryId).toBeTruthy();

    const job = useTableExportsStore
      .getState()
      .jobs.find((item) => item.queryId === call.queryId);
    expect(job?.status).toBe("success");
    expect(job?.tableName).toBe("users");
    expect(job?.result?.rowsExported).toBe(42);
  });

  it("records a structured failure for inline display", async () => {
    mocks.queryExport.mockRejectedValue({
      code: "storageFailed",
      message: "disk full",
    });

    await runTableExport(args);

    const job = useTableExportsStore.getState().jobs[0];
    expect(job.status).toBe("error");
    expect(job.error?.code).toBe("storageFailed");
    expect(job.error?.message).toBe("disk full");
  });

  it("cancels a running table export via query_cancel", async () => {
    let resolveExport!: (result: QueryExportResult) => void;
    mocks.queryExport.mockImplementation(
      (call: { queryId: string }) =>
        new Promise<QueryExportResult>((resolve) => {
          resolveExport = (result) =>
            resolve({ ...result, queryId: call.queryId });
        }),
    );
    mocks.queryCancel.mockResolvedValue(true);

    const run = runTableExport(args);
    const queryId = useTableExportsStore.getState().jobs[0]?.queryId;
    expect(queryId).toBeTruthy();
    expect(useTableExportsStore.getState().jobs[0]?.status).toBe("running");

    await cancelTableExport(queryId ?? "");
    expect(mocks.queryCancel).toHaveBeenCalledWith(queryId);
    expect(useTableExportsStore.getState().jobs[0]?.canceling).toBe(true);

    resolveExport(
      makeExportResult({
        queryId: queryId ?? "",
        canceled: true,
        rowsExported: 0,
        bytesWritten: 0,
      }),
    );
    await run;

    const job = useTableExportsStore.getState().jobs[0];
    expect(job.status).toBe("canceled");
    expect(job.result?.canceled).toBe(true);
    expect(job.canceling).toBe(false);
  });
});

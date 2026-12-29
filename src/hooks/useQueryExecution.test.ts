import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConnectionConfig,
  ConnectionInfo,
  QueryEvent,
  QueryRequest,
} from "../bindings";

type ChannelLike = { onmessage?: (event: unknown) => void };

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  lastChannel: null as ChannelLike | null,
}));

vi.mock("@tauri-apps/api/core", () => {
  class MockChannel<T> {
    onmessage: ((event: T) => void) | undefined;
    constructor() {
      mocks.lastChannel = this as unknown as ChannelLike;
    }
  }
  return { Channel: MockChannel, invoke: mocks.invoke };
});

import { useConnectionsStore } from "../stores/connections";
import { useQueriesStore } from "../stores/queries";
import { runQueryExplain } from "./useQueryExecution";

const postgresConfig: ConnectionConfig = {
  driver: "postgres",
  id: "conn-1",
  name: "Test PG",
  host: "localhost",
  port: 5432,
  database: "test",
  username: "postgres",
  sslMode: "prefer",
  sslRootCertPath: null,
  connectTimeoutMs: 5000,
};

const postgresSession: ConnectionInfo = {
  connectionId: "conn-1",
  name: "Test PG",
  driver: "postgres",
  database: "test",
  serverVersion: "PostgreSQL 16",
  readOnly: false,
};

const explainPlanJson = JSON.stringify([
  {
    Plan: {
      "Node Type": "Seq Scan",
      "Relation Name": "users",
      "Startup Cost": 0,
      "Total Cost": 12.5,
      "Plan Rows": 1,
      "Actual Rows": 1,
      "Actual Total Time": 0.05,
      "Actual Loops": 1,
      "Shared Hit Blocks": 1,
      "Shared Read Blocks": 0,
      Plans: [],
    },
    "Planning Time": 0.1,
    "Execution Time": 0.2,
  },
]);

describe("runQueryExplain", () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.lastChannel = null;
    useQueriesStore.setState({ tabs: [], activeTabId: null });
    useConnectionsStore.setState({
      configs: [postgresConfig],
      activeConnectionId: "conn-1",
      sessions: { "conn-1": postgresSession },
      dialog: null,
    });
  });

  it("waits for a finished event delivered after the invoke promise resolves", async () => {
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", "WITH x AS (SELECT 1) SELECT * FROM x");

    mocks.invoke.mockImplementation(async (_command: string, args?: Record<string, unknown>) => {
      const request = (args as { request: QueryRequest }).request;
      const queryId = request.queryId;
      // Simulate Tauri's channel delivery racing behind the invoke response.
      setTimeout(() => {
        const handler = mocks.lastChannel?.onmessage;
        handler?.({
          type: "started",
          queryId,
          columns: [
            {
              name: "QUERY PLAN",
              typeName: "json",
              typeOid: 114,
              nullable: null,
              primaryKey: false,
            },
          ],
        } satisfies QueryEvent);
        handler?.({
          type: "batch",
          batch: {
            queryId,
            batchIndex: 0,
            rows: [[{ type: "json", value: explainPlanJson }]],
          },
        } satisfies QueryEvent);
        handler?.({
          type: "finished",
          queryId,
          stats: {
            queryId,
            rowsReturned: 1,
            rowsAffected: null,
            durationMs: 1,
            canceled: false,
            truncated: false,
            rowCap: 10_000,
          },
        } satisfies QueryEvent);
      }, 5);
      return undefined;
    });

    await runQueryExplain(tabId, "WITH x AS (SELECT 1) SELECT * FROM x");

    const firstCall = mocks.invoke.mock.calls[0] as [string, { request: QueryRequest }];
    expect(firstCall[0]).toBe("query_execute");
    expect(firstCall[1].request.sql).toBe(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) WITH x AS (SELECT 1) SELECT * FROM x",
    );

    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.error).toBeNull();
    expect(tab?.running).toBe(false);
    expect(tab?.runKind).toBeNull();
    expect(tab?.explain?.parsed).toBe(true);
    expect(tab?.explain?.analyzed).toBe(true);
    expect(tab?.explain?.roots[0].nodeType).toBe("Seq Scan");
    expect(tab?.explain?.roots[0].relationName).toBe("users");
  });
});

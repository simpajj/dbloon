import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConnectionConfig,
  ConnectionInfo,
  QueryEvent,
  QueryRequest,
  SchemaNode,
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
import { useReadOnlyGuardStore } from "../stores/readOnlyGuard";
import { useSchemaTreeStore } from "../stores/schemaTree";
import { runQueryExecute, runQueryExplain } from "./useQueryExecution";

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
  environment: "none",
  readOnly: false,
  ssh: null,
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

describe("runQueryExecute schema coordination", () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.lastChannel = null;
    useQueriesStore.setState({ tabs: [], activeTabId: null });
    useSchemaTreeStore.setState({ trees: {}, selectedDatabaseByConnection: {} });
    useConnectionsStore.setState({
      configs: [postgresConfig],
      activeConnectionId: "conn-1",
      sessions: { "conn-1": postgresSession },
      dialog: null,
    });
  });

  it("waits for an in-flight schema lookup on the target database before query_execute", async () => {
    const tabId = useQueriesStore.getState().createTab("conn-1", "SELECT * FROM users", {
      databaseName: "test",
    });
    let releaseRoots!: (nodes: SchemaNode[]) => void;

    mocks.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "schema_get_roots") {
          return new Promise<SchemaNode[]>((resolve) => {
            releaseRoots = resolve;
          });
        }
        if (command === "query_execute") {
          const request = (args as { request: QueryRequest }).request;
          setTimeout(() => {
            const handler = mocks.lastChannel?.onmessage;
            handler?.({
              type: "started",
              queryId: request.queryId,
              columns: [],
            } satisfies QueryEvent);
            handler?.({
              type: "finished",
              queryId: request.queryId,
              stats: {
                queryId: request.queryId,
                rowsReturned: 0,
                rowsAffected: null,
                durationMs: 1,
                canceled: false,
                truncated: false,
                rowCap: 10_000,
              },
            } satisfies QueryEvent);
          }, 0);
          return undefined;
        }
        return undefined;
      },
    );

    const loadingRoots = useSchemaTreeStore
      .getState()
      .loadRoots("conn-1", "test");
    const run = runQueryExecute(tabId, "SELECT * FROM users");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(false);

    releaseRoots([]);
    await loadingRoots;
    await run;
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(true);
  });
});

describe("read-only connection guardrail", () => {
  const readOnlyConfig: ConnectionConfig = {
    ...postgresConfig,
    environment: "production",
    readOnly: true,
  };
  const readOnlySession: ConnectionInfo = {
    ...postgresSession,
    readOnly: true,
  };

  function mockQuerySuccess() {
    mocks.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command !== "query_execute") return undefined;
        const request = (args as { request: QueryRequest }).request;
        setTimeout(() => {
          const handler = mocks.lastChannel?.onmessage;
          handler?.({
            type: "started",
            queryId: request.queryId,
            columns: [],
          } satisfies QueryEvent);
          handler?.({
            type: "finished",
            queryId: request.queryId,
            stats: {
              queryId: request.queryId,
              rowsReturned: 0,
              rowsAffected: null,
              durationMs: 1,
              canceled: false,
              truncated: false,
              rowCap: 10_000,
            },
          } satisfies QueryEvent);
        }, 0);
        return undefined;
      },
    );
  }

  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.lastChannel = null;
    useQueriesStore.setState({ tabs: [], activeTabId: null });
    useReadOnlyGuardStore.setState({ pending: null });
    useSchemaTreeStore.setState({ trees: {}, selectedDatabaseByConnection: {} });
    useConnectionsStore.setState({
      configs: [readOnlyConfig],
      activeConnectionId: "conn-1",
      sessions: { "conn-1": readOnlySession },
      dialog: null,
    });
  });

  it("asks for confirmation before running mutating SQL and cancels cleanly", async () => {
    mockQuerySuccess();
    const sql = "UPDATE users SET name = 'x'";
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", sql, { databaseName: "test" });

    const run = runQueryExecute(tabId, sql);
    const pending = useReadOnlyGuardStore.getState().pending;
    expect(pending).not.toBeNull();
    expect(pending?.sql).toBe(sql);
    expect(pending?.connectionName).toBe("Test PG");
    expect(pending?.environment).toBe("production");
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(false);

    useReadOnlyGuardStore.getState().resolveConfirmation(false);
    await run;

    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(false);
    expect(useReadOnlyGuardStore.getState().pending).toBeNull();
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.running).toBe(false);
  });

  it("executes mutating SQL only after explicit Run Anyway confirmation", async () => {
    mockQuerySuccess();
    const sql = "DELETE FROM users WHERE id = 1";
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", sql, { databaseName: "test" });

    const run = runQueryExecute(tabId, sql);
    expect(useReadOnlyGuardStore.getState().pending).not.toBeNull();
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(false);

    useReadOnlyGuardStore.getState().resolveConfirmation(true);
    await run;

    expect(
      mocks.invoke.mock.calls.some(
        ([command, args]) =>
          command === "query_execute" &&
          (args as { request?: QueryRequest }).request?.sql === sql,
      ),
    ).toBe(true);
  });

  it("does not ask for read-only SQL or when the connection is not flagged", async () => {
    mockQuerySuccess();
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", "SELECT * FROM users", { databaseName: "test" });

    await runQueryExecute(tabId, "SELECT * FROM users");
    expect(useReadOnlyGuardStore.getState().pending).toBeNull();

    useConnectionsStore.setState({
      configs: [{ ...postgresConfig, readOnly: false }],
      activeConnectionId: "conn-1",
      sessions: { "conn-1": { ...postgresSession, readOnly: false } },
      dialog: null,
    });
    const writableTabId = useQueriesStore
      .getState()
      .createTab("conn-1", "UPDATE users SET name = 'y'", {
        databaseName: "test",
      });
    await runQueryExecute(writableTabId, "UPDATE users SET name = 'y'");
    expect(useReadOnlyGuardStore.getState().pending).toBeNull();
  });
});

describe("user-supplied parameter prompts", () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.lastChannel = null;
    useQueriesStore.setState({ tabs: [], activeTabId: null });
    useReadOnlyGuardStore.setState({ pending: null });
    useSchemaTreeStore.setState({ trees: {}, selectedDatabaseByConnection: {} });
    useConnectionsStore.setState({
      configs: [postgresConfig],
      activeConnectionId: "conn-1",
      sessions: { "conn-1": postgresSession },
      dialog: null,
    });
  });

  it("opens a parameter prompt instead of executing when placeholders are detected", async () => {
    const sql = "SELECT * FROM users WHERE id = :id AND tenant = $1";
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", sql, { databaseName: "test" });

    await runQueryExecute(tabId, sql);

    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(false);
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.running).toBe(false);
    expect(tab?.parameterPrompt?.placeholders.map((item) => item.token)).toEqual([
      ":id",
      "$1",
    ]);
    expect(tab?.parameterPrompt?.sql).toBe(sql);
  });

  it("executes with supplied params and sends the IPC binding list", async () => {
    const sql = "SELECT * FROM users WHERE id = :id";
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", sql, { databaseName: "test" });
    const capturedRequests: QueryRequest[] = [];
    mocks.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command !== "query_execute") return undefined;
        const request = (args as { request: QueryRequest }).request;
        capturedRequests.push(request);
        setTimeout(() => {
          const handler = mocks.lastChannel?.onmessage;
          handler?.({
            type: "started",
            queryId: request.queryId,
            columns: [],
          } satisfies QueryEvent);
          handler?.({
            type: "finished",
            queryId: request.queryId,
            stats: {
              queryId: request.queryId,
              rowsReturned: 0,
              rowsAffected: null,
              durationMs: 1,
              canceled: false,
              truncated: false,
              rowCap: 10_000,
            },
          } satisfies QueryEvent);
        }, 0);
        return undefined;
      },
    );

    await runQueryExecute(tabId, sql, {
      params: [{ name: ":id", value: { type: "i64", value: "9223372036854775807" } }],
    });

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].sql).toBe(sql);
    expect(capturedRequests[0].params).toEqual([
      { name: ":id", value: { type: "i64", value: "9223372036854775807" } },
    ]);
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.parameterPrompt).toBeNull();
    expect(tab?.running).toBe(false);
  });

  it("does not open a prompt for parameter-free queries or parameter-like text", async () => {
    const tabId = useQueriesStore
      .getState()
      .createTab("conn-1", "SELECT now()::date, '12:30:00', $$ :ignored $$", {
        databaseName: "test",
      });
    const sql = "SELECT now()::date, '12:30:00', $$ :ignored $$";
    mocks.invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command !== "query_execute") return undefined;
        const request = (args as { request: QueryRequest }).request;
        setTimeout(() => {
          const handler = mocks.lastChannel?.onmessage;
          handler?.({
            type: "finished",
            queryId: request.queryId,
            stats: {
              queryId: request.queryId,
              rowsReturned: 0,
              rowsAffected: null,
              durationMs: 1,
              canceled: false,
              truncated: false,
              rowCap: 10_000,
            },
          } satisfies QueryEvent);
        }, 0);
        return undefined;
      },
    );

    const run = runQueryExecute(tabId, sql);
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.parameterPrompt).toBeNull();
    await run;
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === "query_execute"),
    ).toBe(true);
  });
});

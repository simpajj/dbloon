import { describe, expect, it } from "vitest";
import type { PgSessionInfo } from "../bindings";
import {
  filterAndSortSessions,
  formatSessionDuration,
  isSessionBlocked,
  isSessionWaiting,
  sessionStateTone,
  sessionWaitText,
} from "./sessions";

function session(overrides: Partial<PgSessionInfo> = {}): PgSessionInfo {
  return {
    pid: 1,
    databaseName: "app",
    username: "alice",
    applicationName: "psql",
    clientAddr: null,
    state: "active",
    waitEventType: null,
    waitEvent: null,
    blockingPids: [],
    durationMs: "1000",
    query: "SELECT 1",
    ...overrides,
  };
}

describe("session helpers", () => {
  it("hides only plain idle sessions by default and searches user/db/app/query", () => {
    const sessions = [
      session({ pid: 1, state: "active", query: "SELECT * FROM orders" }),
      session({ pid: 2, state: "idle", query: "SELECT 2" }),
      session({
        pid: 3,
        state: "idle in transaction",
        username: "bob",
        databaseName: "analytics",
        applicationName: "worker",
        query: "UPDATE jobs SET done = true",
      }),
    ];

    const activeOnly = filterAndSortSessions(sessions, {
      hideIdle: true,
      search: "",
      sortKey: null,
      sortDirection: "asc",
    });
    expect(activeOnly.map((item) => item.pid)).toEqual([1, 3]);

    const searched = filterAndSortSessions(sessions, {
      hideIdle: false,
      search: "ORDERS",
      sortKey: null,
      sortDirection: "asc",
    });
    expect(searched.map((item) => item.pid)).toEqual([1]);

    expect(
      filterAndSortSessions(sessions, {
        hideIdle: true,
        search: "worker",
        sortKey: null,
        sortDirection: "asc",
      }).map((item) => item.pid),
    ).toEqual([3]);

    expect(
      filterAndSortSessions(sessions, {
        hideIdle: true,
        search: "analytics",
        sortKey: null,
        sortDirection: "asc",
      }).map((item) => item.pid),
    ).toEqual([3]);

    expect(
      filterAndSortSessions(sessions, {
        hideIdle: true,
        search: "alice",
        sortKey: null,
        sortDirection: "asc",
      }).map((item) => item.pid),
    ).toEqual([1]);
  });

  it("sorts durations numerically with nulls last and ties by pid", () => {
    const sessions = [
      session({ pid: 30, durationMs: null }),
      session({ pid: 10, durationMs: "9000" }),
      session({ pid: 20, durationMs: "1200" }),
      session({ pid: 40, durationMs: "1200" }),
    ];

    expect(
      filterAndSortSessions(sessions, {
        hideIdle: false,
        search: "",
        sortKey: "duration",
        sortDirection: "desc",
      }).map((item) => item.pid),
    ).toEqual([10, 20, 40, 30]);

    expect(
      filterAndSortSessions(sessions, {
        hideIdle: false,
        search: "",
        sortKey: "duration",
        sortDirection: "asc",
      }).map((item) => item.pid),
    ).toEqual([20, 40, 10, 30]);
  });

  it("classifies state pills and waiting/blocked sessions", () => {
    expect(sessionStateTone(session({ state: "active" }))).toBe("active");
    expect(
      sessionStateTone(session({ state: "idle in transaction" })),
    ).toBe("warn");
    expect(
      sessionStateTone(session({ state: "idle in transaction (aborted)" })),
    ).toBe("warn");
    expect(sessionStateTone(session({ state: "idle" }))).toBe("idle");
    expect(
      sessionStateTone(
        session({
          state: "active",
          waitEventType: "Lock",
          waitEvent: "relation",
          blockingPids: [7],
        }),
      ),
    ).toBe("danger");
    expect(
      sessionStateTone(
        session({ state: "active", waitEventType: "IO", waitEvent: "DataFileRead" }),
      ),
    ).toBe("danger");
    expect(
      isSessionWaiting(
        session({ state: "idle", waitEventType: "Client", waitEvent: "ClientRead" }),
      ),
    ).toBe(false);

    const blocked = session({ blockingPids: [7, 8] });
    expect(isSessionBlocked(blocked)).toBe(true);
    expect(isSessionWaiting(blocked)).toBe(true);
    expect(
      sessionWaitText(
        session({ waitEventType: "Lock", waitEvent: "tuple" }),
      ),
    ).toBe("Lock: tuple");
    expect(sessionWaitText(session())).toBe("");
  });

  it("formats exact millisecond durations for compact display", () => {
    expect(formatSessionDuration(null)).toBe("—");
    expect(formatSessionDuration("not-a-number")).toBe("—");
    expect(formatSessionDuration("250")).toBe("250 ms");
    expect(formatSessionDuration("1500")).toBe("1.5 s");
    expect(formatSessionDuration("125000")).toBe("2m 5s");
    expect(formatSessionDuration("3660000")).toBe("1h 1m");
  });
});

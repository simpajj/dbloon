import type { PgSessionInfo } from "../bindings";

export type SessionSortKey =
  | "pid"
  | "state"
  | "duration"
  | "username"
  | "databaseName"
  | "applicationName"
  | "wait"
  | "query";

export type SessionSortDirection = "asc" | "desc";

export type SessionStateTone = "active" | "warn" | "danger" | "idle" | "neutral";

export type SessionFilterOptions = {
  hideIdle: boolean;
  search: string;
  sortKey: SessionSortKey | null;
  sortDirection: SessionSortDirection;
};

export function isIdleSession(session: PgSessionInfo): boolean {
  return (session.state ?? "").trim().toLowerCase() === "idle";
}

export function isSessionBlocked(session: PgSessionInfo): boolean {
  return session.blockingPids.length > 0;
}

export function isSessionWaiting(session: PgSessionInfo): boolean {
  if (isSessionBlocked(session)) return true;
  const waitType = (session.waitEventType ?? "").trim().toLowerCase();
  const waitEvent = (session.waitEvent ?? "").trim().toLowerCase();
  if (!waitType && !waitEvent) return false;
  if (waitType === "client" && waitEvent === "clientread") return false;
  return true;
}

export function sessionStateLabel(session: PgSessionInfo): string {
  const state = session.state?.trim();
  return state && state.length > 0 ? state : "unknown";
}

export function sessionWaitText(session: PgSessionInfo): string {
  if (session.waitEventType && session.waitEvent) {
    return `${session.waitEventType}: ${session.waitEvent}`;
  }
  return session.waitEventType ?? session.waitEvent ?? "";
}

export function sessionStateTone(session: PgSessionInfo): SessionStateTone {
  if (isSessionWaiting(session)) return "danger";
  const state = (session.state ?? "").trim().toLowerCase();
  if (state === "active" || state === "fastpath function call") return "active";
  if (state.startsWith("idle in transaction")) return "warn";
  if (state === "idle" || state === "disabled") return "idle";
  return "neutral";
}

export function sessionDurationNumber(durationMs: string | null): number | null {
  if (!durationMs) return null;
  const value = Number(durationMs);
  return Number.isFinite(value) ? value : null;
}

export function formatSessionDuration(durationMs: string | null): string {
  const ms = sessionDurationNumber(durationMs);
  if (ms === null) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)} s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

function searchableText(session: PgSessionInfo): string {
  return [
    session.username,
    session.databaseName,
    session.applicationName,
    session.query,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\n")
    .toLowerCase();
}

function waitSortText(session: PgSessionInfo): string | null {
  const wait = sessionWaitText(session);
  const blocking =
    session.blockingPids.length > 0
      ? `blocked by ${session.blockingPids.join(",")}`
      : "";
  const text = [wait, blocking].filter((part) => part.length > 0).join(" ");
  return text.length > 0 ? text : null;
}

function stateSortText(session: PgSessionInfo): string {
  return sessionStateLabel(session);
}

function compareNullableText(
  left: string | null,
  right: string | null,
  direction: number,
): number {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return (
    left.localeCompare(right, undefined, { sensitivity: "base" }) * direction
  );
}

function compareNullableNumber(
  left: number | null,
  right: number | null,
  direction: number,
): number {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return (left - right) * direction;
}

function compareSessions(
  left: PgSessionInfo,
  right: PgSessionInfo,
  key: SessionSortKey,
  direction: number,
): number {
  switch (key) {
    case "pid":
      return (left.pid - right.pid) * direction;
    case "state":
      return compareNullableText(
        stateSortText(left),
        stateSortText(right),
        direction,
      );
    case "duration":
      return compareNullableNumber(
        sessionDurationNumber(left.durationMs),
        sessionDurationNumber(right.durationMs),
        direction,
      );
    case "username":
      return compareNullableText(left.username, right.username, direction);
    case "databaseName":
      return compareNullableText(
        left.databaseName,
        right.databaseName,
        direction,
      );
    case "applicationName":
      return compareNullableText(
        left.applicationName,
        right.applicationName,
        direction,
      );
    case "wait":
      return compareNullableText(
        waitSortText(left),
        waitSortText(right),
        direction,
      );
    case "query":
      return compareNullableText(left.query, right.query, direction);
  }
}

export function filterAndSortSessions(
  sessions: PgSessionInfo[],
  options: SessionFilterOptions,
): PgSessionInfo[] {
  const needle = options.search.trim().toLowerCase();
  const filtered = sessions.filter((session) => {
    if (options.hideIdle && isIdleSession(session)) return false;
    if (!needle) return true;
    return searchableText(session).includes(needle);
  });

  if (!options.sortKey) return filtered;

  const direction = options.sortDirection === "asc" ? 1 : -1;
  const sortKey = options.sortKey;
  return [...filtered].sort((left, right) => {
    const comparison = compareSessions(left, right, sortKey, direction);
    if (comparison !== 0) return comparison;
    return left.pid - right.pid;
  });
}

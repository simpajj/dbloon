import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AppError,
  ConnectionEnvironment,
  ConnectionId,
  PgSessionInfo,
} from "../../bindings";
import {
  cancelPgBackend,
  listPgSessions,
  terminatePgBackend,
} from "../../api/sessions";
import { createAppError, normalizeAppError } from "../../api/invoke";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";
import { ErrorBanner } from "../results/ErrorBanner";
import { environmentPresentation } from "../../utils/environment";
import {
  filterAndSortSessions,
  formatSessionDuration,
  sessionStateLabel,
  sessionStateTone,
  sessionWaitText,
  type SessionSortDirection,
  type SessionSortKey,
  type SessionStateTone,
} from "../../utils/sessions";

type SessionsModalProps = {
  connectionId: ConnectionId;
  connectionName: string;
  databaseName: string | null;
  environment: ConnectionEnvironment;
  readOnly: boolean;
  onClose: () => void;
};

type BusyAction = {
  pid: number;
  action: "cancel" | "terminate";
};

const TONE_CLASSES: Record<SessionStateTone, string> = {
  active: "border-success/40 bg-success/10 text-success",
  warn: "border-warn/40 bg-warn/10 text-warn",
  danger: "border-danger/45 bg-danger/10 text-danger",
  idle: "border-border bg-panel2 text-muted",
  neutral: "border-border-strong bg-panel2 text-fg",
};

function compactQuery(query: string | null): string {
  if (!query) return "";
  return query.replace(/\s+/g, " ").trim();
}

function SortHeader({
  label,
  sortKey,
  activeKey,
  direction,
  onSort,
}: {
  label: string;
  sortKey: SessionSortKey;
  activeKey: SessionSortKey | null;
  direction: SessionSortDirection;
  onSort: (key: SessionSortKey) => void;
}) {
  const active = activeKey === sortKey;
  return (
    <th className="px-2 py-1.5 text-left text-[9.5px] font-semibold uppercase tracking-[0.05em] text-muted">
      <button
        type="button"
        className={`inline-flex max-w-full items-center gap-0.5 uppercase tracking-[0.05em] ${
          active ? "text-fg" : "hover:text-fg"
        }`}
        title={`Sort by ${label}`}
        onClick={() => onSort(sortKey)}
      >
        <span className="truncate">{label}</span>
        {active ? (
          <Icon
            name="chevronDown"
            size={9}
            className={`shrink-0 text-accent ${direction === "asc" ? "rotate-180" : ""}`}
          />
        ) : null}
      </button>
    </th>
  );
}

function SessionErrorNotice({
  error,
  onDismiss,
}: {
  error: AppError;
  onDismiss?: () => void;
}) {
  const permissionDenied = error.sqlState === "42501";
  return (
    <div className="shrink-0 overflow-hidden rounded-[6px] border border-danger/35 bg-danger/5">
      <ErrorBanner error={error} onDismiss={onDismiss} />
      {permissionDenied ? (
        <div className="border-t border-danger/25 px-2.5 py-1.5 text-[10.5px] leading-relaxed text-muted">
          PostgreSQL denied this operation due to insufficient privileges
          (SQLSTATE 42501). Inspecting all sessions or cancelling/terminating
          other roles&apos; backends requires a superuser or membership in{" "}
          <code className="font-mono text-fg">pg_signal_backend</code>.
        </div>
      ) : null}
    </div>
  );
}

export function SessionsModal({
  connectionId,
  connectionName,
  databaseName,
  environment,
  readOnly,
  onClose,
}: SessionsModalProps) {
  const [sessions, setSessions] = useState<PgSessionInfo[]>([]);
  const [refreshing, setRefreshing] = useState(true);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [actionError, setActionError] = useState<AppError | null>(null);
  const [autoRefresh, setAutoRefresh] = useState<"off" | "2000" | "5000">("off");
  const [hideIdle, setHideIdle] = useState(true);
  const [filterText, setFilterText] = useState("");
  const [sortKey, setSortKey] = useState<SessionSortKey | null>(null);
  const [sortDirection, setSortDirection] =
    useState<SessionSortDirection>("asc");
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const [terminateTarget, setTerminateTarget] =
    useState<PgSessionInfo | null>(null);
  const [busy, setBusy] = useState<BusyAction | null>(null);
  const requestSeq = useRef(0);

  const refresh = useCallback(async () => {
    const requestId = ++requestSeq.current;
    setRefreshing(true);
    try {
      const rows = await listPgSessions(connectionId, databaseName);
      if (requestId !== requestSeq.current) return;
      setSessions(rows);
      setLoadError(null);
    } catch (caught) {
      if (requestId !== requestSeq.current) return;
      setLoadError(normalizeAppError(caught));
    } finally {
      if (requestId === requestSeq.current) setRefreshing(false);
    }
  }, [connectionId, databaseName]);

  useEffect(() => {
    requestSeq.current += 1;
    setSessions([]);
    setSelectedPid(null);
    setTerminateTarget(null);
    setLoadError(null);
    setActionError(null);
    setBusy(null);
    setRefreshing(true);
    void refresh();
    return () => {
      requestSeq.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    if (autoRefresh === "off" || terminateTarget !== null) return;
    const intervalMs = autoRefresh === "2000" ? 2000 : 5000;
    const timer = window.setInterval(() => {
      void refresh();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [autoRefresh, refresh, terminateTarget]);

  const visibleSessions = useMemo(
    () =>
      filterAndSortSessions(sessions, {
        hideIdle,
        search: filterText,
        sortKey,
        sortDirection,
      }),
    [sessions, hideIdle, filterText, sortKey, sortDirection],
  );

  const selectedSession =
    selectedPid === null
      ? null
      : (sessions.find((item) => item.pid === selectedPid) ?? null);

  const environmentView = environmentPresentation(environment);
  const hasEnvironmentTag = environment !== "none";
  const isProduction = environment === "production";

  const handleSort = (key: SessionSortKey) => {
    if (sortKey === key) {
      setSortDirection((current) =>
        current === "asc" ? "desc" : "asc",
      );
      return;
    }
    setSortKey(key);
    setSortDirection(key === "duration" ? "desc" : "asc");
  };

  const handleCancel = async (session: PgSessionInfo) => {
    if (busy !== null) return;
    setBusy({ pid: session.pid, action: "cancel" });
    setActionError(null);
    try {
      const signaled = await cancelPgBackend(connectionId, session.pid);
      if (!signaled) {
        setActionError(
          createAppError(
            "queryFailed",
            `PostgreSQL did not send a cancel signal to backend ${session.pid}; it may have already exited or belong to another role.`,
          ),
        );
      }
      await refresh();
    } catch (caught) {
      setActionError(normalizeAppError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmTerminate = async () => {
    if (terminateTarget === null || busy !== null) return;
    const target = terminateTarget;
    setBusy({ pid: target.pid, action: "terminate" });
    setActionError(null);
    try {
      const signaled = await terminatePgBackend(connectionId, target.pid);
      setTerminateTarget(null);
      if (!signaled) {
        setActionError(
          createAppError(
            "queryFailed",
            `PostgreSQL did not terminate backend ${target.pid}; it may have already exited or belong to another role.`,
          ),
        );
      } else if (selectedPid === target.pid) {
        setSelectedPid(null);
      }
      await refresh();
    } catch (caught) {
      setTerminateTarget(null);
      setActionError(normalizeAppError(caught));
    } finally {
      setBusy(null);
    }
  };

  if (terminateTarget !== null) {
    const target = terminateTarget;
    return (
      <Modal
        title="Terminate PostgreSQL Backend"
        widthClass="w-[560px]"
        onClose={() => {
          if (busy === null) setTerminateTarget(null);
        }}
        footer={
          <>
            <button
              type="button"
              className="btn"
              onClick={() => setTerminateTarget(null)}
              disabled={busy !== null}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void handleConfirmTerminate()}
              disabled={busy !== null}
            >
              {busy?.action === "terminate" ? <Spinner /> : null}
              Terminate Backend
            </button>
          </>
        }
      >
        <div className="space-y-3 text-[12px]">
          <div className="flex items-start gap-2 rounded-[6px] border border-danger/40 bg-danger/10 px-2.5 py-2 text-danger">
            <Icon name="alert" size={14} className="mt-0.5 shrink-0" />
            <div className="min-w-0 space-y-1">
              <div className="font-medium">
                Terminate backend PID {target.pid}?
              </div>
              <div className="text-[11px] text-fg/85">
                This forcibly closes the session, rolls back any open
                transaction, and interrupts its current query. The client will
                be disconnected.
              </div>
            </div>
          </div>

          {hasEnvironmentTag ? (
            <div
              className={`flex items-start gap-2 rounded-[6px] border px-2.5 py-2 ${
                isProduction
                  ? "border-danger/50 bg-danger/10"
                  : environment === "staging"
                    ? "border-warn/40 bg-warn/10"
                    : "border-border bg-panel2"
              }`}
            >
              <span
                className={`mt-0.5 shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[9px] font-semibold uppercase tracking-[0.06em] ${environmentView.pillClass}`}
              >
                {environmentView.label}
              </span>
              <div className="min-w-0 text-[11px]">
                {isProduction ? (
                  <>
                    <span className="font-semibold text-danger">
                      Production connection.
                    </span>{" "}
                    Terminating a backend can interrupt live application traffic
                    and roll back production work. Confirm the PID carefully.
                  </>
                ) : (
                  <>
                    This connection is tagged{" "}
                    <span className="font-medium text-fg">
                      {environmentView.label}
                    </span>
                    . Confirm the PID carefully before terminating.
                  </>
                )}
              </div>
            </div>
          ) : null}

          {readOnly ? (
            <div className="flex items-start gap-2 rounded-[6px] border border-warn/35 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
              <Icon name="lock" size={12} className="mt-0.5 shrink-0" />
              <span>
                This connection is marked read-only. Backend termination still
                sends a signal to the PostgreSQL server.
              </span>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-[6px] border border-border bg-panel2 px-2.5 py-2 text-[11px]">
            <div>
              <span className="text-muted">PID </span>
              <span className="font-mono">{target.pid}</span>
            </div>
            <div>
              <span className="text-muted">State </span>
              <span
                className={`rounded-[3px] border px-1.5 py-[0.5px] text-[10px] ${TONE_CLASSES[sessionStateTone(target)]}`}
              >
                {sessionStateLabel(target)}
              </span>
            </div>
            <div>
              <span className="text-muted">User </span>
              <span className="font-mono">{target.username ?? "—"}</span>
            </div>
            <div>
              <span className="text-muted">Database </span>
              <span className="font-mono">{target.databaseName ?? "—"}</span>
            </div>
            <div>
              <span className="text-muted">App </span>
              <span className="font-mono">{target.applicationName ?? "—"}</span>
            </div>
            <div>
              <span className="text-muted">Duration </span>
              <span className="font-mono">
                {formatSessionDuration(target.durationMs)}
              </span>
            </div>
          </div>

          <div>
            <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-[0.08em] text-faint">
              Query
            </div>
            <pre className="max-h-[180px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-border bg-input px-2.5 py-2 font-mono text-[11px] leading-relaxed text-fg">
              {target.query ?? "(no query text)"}
            </pre>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={`Live Sessions — ${connectionName}`}
      widthClass="w-[1180px]"
      onClose={() => {
        if (busy === null) onClose();
      }}
    >
      <div className="flex min-h-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="btn"
            onClick={() => void refresh()}
            disabled={refreshing}
            title="Refresh pg_stat_activity"
          >
            {refreshing ? <Spinner /> : <Icon name="refresh" />}
            Refresh
          </button>

          <label className="flex items-center gap-1 text-[10.5px] text-muted">
            Auto
            <select
              className="input h-[22px] w-[62px] px-1 text-[10.5px]"
              value={autoRefresh}
              aria-label="Auto-refresh interval"
              onChange={(event) =>
                setAutoRefresh(
                  event.target.value as "off" | "2000" | "5000",
                )
              }
            >
              <option value="off">Off</option>
              <option value="2000">2s</option>
              <option value="5000">5s</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 px-0.5 text-[10.5px] text-muted">
            <input
              type="checkbox"
              className="h-3 w-3 accent-[var(--accent)]"
              checked={hideIdle}
              onChange={(event) => setHideIdle(event.target.checked)}
            />
            Hide idle
          </label>

          <div className="relative min-w-[180px] flex-1">
            <Icon
              name="search"
              size={10}
              className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-faint"
            />
            <input
              type="text"
              className="input h-[22px] pl-6 text-[11px]"
              placeholder="Filter user, database, app, or query…"
              aria-label="Filter sessions"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
            />
          </div>

          {hasEnvironmentTag ? (
            <span
              className={`shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[9px] font-semibold uppercase tracking-[0.06em] ${environmentView.pillClass}`}
            >
              {environmentView.label}
            </span>
          ) : null}
          {readOnly ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted"
              title="Read-only connection"
            >
              <Icon name="lock" size={10} />
              Read-only
            </span>
          ) : null}
          <span className="shrink-0 text-[10px] text-muted">
            {visibleSessions.length} of {sessions.length} sessions
          </span>
        </div>

        {loadError ? (
          <SessionErrorNotice
            error={loadError}
            onDismiss={() => setLoadError(null)}
          />
        ) : null}
        {actionError ? (
          <SessionErrorNotice
            error={actionError}
            onDismiss={() => setActionError(null)}
          />
        ) : null}

        <div className="max-h-[52vh] overflow-auto rounded-[6px] border border-border bg-bg">
          <table className="w-full min-w-[1040px] table-fixed border-collapse text-left text-[11px]">
            <colgroup>
              <col style={{ width: 54 }} />
              <col style={{ width: 140 }} />
              <col style={{ width: 84 }} />
              <col style={{ width: 100 }} />
              <col style={{ width: 104 }} />
              <col style={{ width: 110 }} />
              <col style={{ width: 170 }} />
              <col />
              <col style={{ width: 124 }} />
            </colgroup>
            <thead className="sticky top-0 z-10 border-b border-border bg-panel2">
              <tr>
                <SortHeader
                  label="PID"
                  sortKey="pid"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="State"
                  sortKey="state"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="Duration"
                  sortKey="duration"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="User"
                  sortKey="username"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="Database"
                  sortKey="databaseName"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="App"
                  sortKey="applicationName"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="Wait / Blocking PIDs"
                  sortKey="wait"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <SortHeader
                  label="Query"
                  sortKey="query"
                  activeKey={sortKey}
                  direction={sortDirection}
                  onSort={handleSort}
                />
                <th className="px-2 py-1.5 text-right text-[9.5px] font-semibold uppercase tracking-[0.05em] text-muted">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleSessions.length === 0 ? (
                <tr>
                  <td
                    colSpan={9}
                    className="px-3 py-8 text-center text-[11px] text-muted"
                  >
                    {refreshing && sessions.length === 0 ? (
                      <span className="inline-flex items-center gap-2">
                        <Spinner />
                        Loading live sessions…
                      </span>
                    ) : sessions.length === 0 ? (
                      "No live PostgreSQL sessions."
                    ) : (
                      "No sessions match the current filters."
                    )}
                  </td>
                </tr>
              ) : (
                visibleSessions.map((session) => {
                  const selected = session.pid === selectedPid;
                  const waitText = sessionWaitText(session);
                  const queryPreview = compactQuery(session.query);
                  const rowBusy = busy?.pid === session.pid;
                  return (
                    <tr
                      key={session.pid}
                      className={`cursor-pointer border-b border-border/60 align-middle last:border-b-0 ${
                        selected
                          ? "bg-[var(--active)]"
                          : "hover:bg-[var(--hover)]"
                      }`}
                      onClick={() =>
                        setSelectedPid((current) =>
                          current === session.pid ? null : session.pid,
                        )
                      }
                    >
                      <td className="truncate px-2 py-1 font-mono">
                        {session.pid}
                      </td>
                      <td className="px-2 py-1">
                        <span
                          className={`inline-block max-w-full truncate rounded-[3px] border px-1.5 py-[0.5px] text-[10px] font-medium ${TONE_CLASSES[sessionStateTone(session)]}`}
                          title={sessionStateLabel(session)}
                        >
                          {sessionStateLabel(session)}
                        </span>
                      </td>
                      <td className="truncate whitespace-nowrap px-2 py-1 font-mono text-[10.5px]">
                        {formatSessionDuration(session.durationMs)}
                      </td>
                      <td
                        className="truncate px-2 py-1 font-mono text-[10.5px]"
                        title={session.username ?? undefined}
                      >
                        {session.username ?? "—"}
                      </td>
                      <td
                        className="truncate px-2 py-1 font-mono text-[10.5px]"
                        title={session.databaseName ?? undefined}
                      >
                        {session.databaseName ?? "—"}
                      </td>
                      <td
                        className="truncate px-2 py-1 font-mono text-[10.5px]"
                        title={session.applicationName ?? undefined}
                      >
                        {session.applicationName ?? "—"}
                      </td>
                      <td className="px-2 py-1">
                        <div className="min-w-0 space-y-0.5">
                          {waitText ? (
                            <div
                              className="truncate font-mono text-[10px] text-fg/85"
                              title={waitText}
                            >
                              {waitText}
                            </div>
                          ) : null}
                          {session.blockingPids.length > 0 ? (
                            <div
                              className="truncate font-mono text-[10px] font-semibold text-danger"
                              title={`Blocked by PID ${session.blockingPids.join(", ")}`}
                            >
                              Blocked by {session.blockingPids.join(", ")}
                            </div>
                          ) : null}
                          {!waitText && session.blockingPids.length === 0 ? (
                            <span className="text-faint">—</span>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-2 py-1">
                        <span
                          className="block truncate font-mono text-[10.5px] text-fg/85"
                          title={queryPreview || undefined}
                        >
                          {queryPreview || "—"}
                        </span>
                      </td>
                      <td className="px-2 py-1">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            className="btn h-[19px] px-1.5 text-[10px]"
                            title="Cancel the current query on this backend"
                            disabled={busy !== null}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleCancel(session);
                            }}
                          >
                            {rowBusy && busy?.action === "cancel" ? (
                              <Spinner />
                            ) : null}
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger h-[19px] px-1.5 text-[10px]"
                            title="Terminate this backend (requires confirmation)"
                            disabled={busy !== null}
                            onClick={(event) => {
                              event.stopPropagation();
                              setActionError(null);
                              setTerminateTarget(session);
                            }}
                          >
                            Terminate
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {selectedSession ? (
          <div className="shrink-0 rounded-[6px] border border-border bg-panel2">
            <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5">
              <div className="flex min-w-0 items-center gap-2 text-[11px]">
                <span className="font-semibold">
                  PID {selectedSession.pid}
                </span>
                <span
                  className={`shrink-0 rounded-[3px] border px-1.5 py-[0.5px] text-[10px] font-medium ${TONE_CLASSES[sessionStateTone(selectedSession)]}`}
                >
                  {sessionStateLabel(selectedSession)}
                </span>
                <span className="min-w-0 truncate text-[10.5px] text-muted">
                  {selectedSession.username ?? "—"} ·{" "}
                  {selectedSession.databaseName ?? "—"} ·{" "}
                  {selectedSession.applicationName ?? "—"}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon h-[20px] w-[20px] shrink-0"
                title="Close query details"
                aria-label="Close query details"
                onClick={() => setSelectedPid(null)}
              >
                <Icon name="x" size={10} />
              </button>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 px-2.5 py-1.5 text-[10.5px] text-muted">
              <span>
                Duration{" "}
                <span className="font-mono text-fg">
                  {formatSessionDuration(selectedSession.durationMs)}
                </span>
              </span>
              <span>
                Client{" "}
                <span className="font-mono text-fg">
                  {selectedSession.clientAddr ?? "—"}
                </span>
              </span>
              {sessionWaitText(selectedSession) ? (
                <span>
                  Wait{" "}
                  <span className="font-mono text-fg">
                    {sessionWaitText(selectedSession)}
                  </span>
                </span>
              ) : null}
              {selectedSession.blockingPids.length > 0 ? (
                <span>
                  Blocked by{" "}
                  <span className="font-mono font-semibold text-danger">
                    {selectedSession.blockingPids.join(", ")}
                  </span>
                </span>
              ) : null}
            </div>
            <pre className="max-h-[180px] overflow-auto whitespace-pre-wrap break-words border-t border-border bg-input px-2.5 py-2 font-mono text-[11px] leading-relaxed text-fg">
              {selectedSession.query ?? "(no query text)"}
            </pre>
          </div>
        ) : (
          <div className="px-0.5 text-[10px] text-faint">
            Click a session row to inspect its full SQL text.
          </div>
        )}
      </div>
    </Modal>
  );
}

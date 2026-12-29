import { useMemo } from "react";
import { Spinner } from "../common/Spinner";
import type { QueryTab } from "../../types/ui";
import { isReadOnlySql } from "../../utils/sql";

export function StatusBar({
  tab,
}: {
  tab: Pick<
    QueryTab,
    "running" | "canceling" | "rowCount" | "stats" | "error" | "lastExecutedSql"
  >;
}) {
  const stats = tab.stats;
  const readOnly = useMemo(
    () => (tab.lastExecutedSql ? isReadOnlySql(tab.lastExecutedSql) : true),
    [tab.lastExecutedSql],
  );
  const truncatedMutating = !!stats?.truncated && !readOnly;

  return (
    <div className="flex h-6 shrink-0 items-center gap-2 overflow-hidden border-t border-border bg-panel px-2.5 text-[10.5px] text-muted">
      <div className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
        {tab.running ? (
          <>
            <Spinner />
            <span className="text-fg/90">{tab.canceling ? "Canceling…" : "Running…"}</span>
            <span>·</span>
            <span>
              {tab.rowCount} {tab.rowCount === 1 ? "row" : "rows"}
            </span>
          </>
        ) : stats ? (
          <>
            <span>{stats.durationMs} ms</span>
            <span>·</span>
            <span>
              {stats.rowsReturned} {stats.rowsReturned === 1 ? "row" : "rows"}
            </span>
            {stats.rowsAffected !== null ? (
              <>
                <span>·</span>
                <span>
                  Rows affected: <span className="font-mono text-fg/90">{stats.rowsAffected}</span>
                </span>
              </>
            ) : null}
            {stats.canceled ? (
              <span className="rounded-[3px] bg-warn/15 px-1.5 py-[1px] text-[9.5px] font-semibold uppercase tracking-wide text-warn">
                Canceled
              </span>
            ) : null}
            {stats.truncated ? (
              <span
                className={`rounded-[3px] px-1.5 py-[1px] text-[9.5px] font-semibold uppercase tracking-wide ${
                  truncatedMutating
                    ? "bg-danger/15 text-danger"
                    : "bg-warn/15 text-warn"
                }`}
                title={
                  truncatedMutating
                    ? `Row cap ${stats.rowCap} reached; non-read-only statement was aborted`
                    : `Stopped after ${stats.rowCap} rows`
                }
              >
                Truncated{truncatedMutating ? " · statement aborted" : ` at ${stats.rowCap} rows`}
              </span>
            ) : null}
            {stats.rowCap > 0 ? (
              <span className="text-faint">cap {stats.rowCap}</span>
            ) : null}
          </>
        ) : tab.error ? (
          <span>Query failed</span>
        ) : (
          <span>Ready</span>
        )}
      </div>
      {truncatedMutating ? (
        <span className="truncate font-medium text-danger" title="Non-read-only statement aborted at the row cap">
          Row cap reached — changes may be incomplete
        </span>
      ) : null}
    </div>
  );
}

import { useMemo } from "react";
import { Spinner } from "../common/Spinner";
import type { QueryRunKind, QueryTab, ResultView } from "../../types/ui";
import type { ExplainNode, ExplainPlan } from "../../utils/explain";
import { isReadOnlySql } from "../../utils/sql";

function countPlanNodes(nodes: ExplainNode[]): number {
  return nodes.reduce(
    (sum, node) => sum + 1 + countPlanNodes(node.children),
    0,
  );
}

export function StatusBar({
  tab,
  columnCount = 0,
  view = "results",
  plan = null,
  runKind = null,
}: {
  tab: Pick<
    QueryTab,
    "running" | "canceling" | "rowCount" | "stats" | "error" | "lastExecutedSql"
  >;
  columnCount?: number;
  view?: ResultView;
  plan?: ExplainPlan | null;
  runKind?: QueryRunKind | null;
}) {
  const stats = tab.stats;
  const readOnly = useMemo(
    () => (tab.lastExecutedSql ? isReadOnlySql(tab.lastExecutedSql) : true),
    [tab.lastExecutedSql],
  );
  const truncatedMutating = !!stats?.truncated && !readOnly;

  if (view === "explain") {
    const nodeCount = plan ? countPlanNodes(plan.roots) : 0;
    return (
      <div className="flex h-6 shrink-0 items-center gap-2 overflow-hidden border-t border-border bg-panel px-2.5 text-[10.5px] tabular-nums text-muted">
        <div className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
          {tab.running && runKind === "explain" ? (
            <>
              <Spinner />
              <span className="text-fg/90">
                {tab.canceling ? "Canceling…" : "Explaining…"}
              </span>
            </>
          ) : plan ? (
            <>
              <span>
                {plan.driver === "sqlite"
                  ? "EXPLAIN QUERY PLAN"
                  : plan.analyzed
                    ? "EXPLAIN ANALYZE"
                    : "EXPLAIN"}
              </span>
              {plan.durationMs !== null ? (
                <>
                  <span>·</span>
                  <span>{plan.durationMs} ms</span>
                </>
              ) : null}
              <span>·</span>
              <span>
                {plan.parsed
                  ? `${nodeCount} ${nodeCount === 1 ? "node" : "nodes"}`
                  : "Raw plan output"}
              </span>
              {plan.canceled ? (
                <span className="rounded-[3px] bg-warn/15 px-1.5 py-[1px] text-[9.5px] font-semibold uppercase tracking-wide text-warn">
                  Canceled
                </span>
              ) : null}
            </>
          ) : tab.error ? (
            <span>Explain failed</span>
          ) : (
            <span>No plan</span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-6 shrink-0 items-center gap-2 overflow-hidden border-t border-border bg-panel px-2.5 text-[10.5px] tabular-nums text-muted">
      <div className="flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
        {tab.running ? (
          <>
            <Spinner />
            <span className="text-fg/90">{tab.canceling ? "Canceling…" : "Running…"}</span>
            <span>·</span>
            <span>
              {tab.rowCount} {tab.rowCount === 1 ? "row" : "rows"}
            </span>
            {columnCount > 0 ? (
              <>
                <span>·</span>
                <span>
                  {columnCount} {columnCount === 1 ? "col" : "cols"}
                </span>
              </>
            ) : null}
          </>
        ) : stats ? (
          <>
            <span>{stats.durationMs} ms</span>
            <span>·</span>
            <span>
              {stats.rowsReturned} {stats.rowsReturned === 1 ? "row" : "rows"}
            </span>
            {columnCount > 0 ? (
              <>
                <span>·</span>
                <span>
                  {columnCount} {columnCount === 1 ? "col" : "cols"}
                </span>
              </>
            ) : null}
            {stats.rowsAffected !== null ? (
              <>
                <span>·</span>
                <span>
                  Rows affected: <span className="text-fg/90">{stats.rowsAffected}</span>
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

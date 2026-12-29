import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { ErrorBanner } from "./ErrorBanner";
import { ResultsGrid } from "./ResultsGrid";
import { StatusBar } from "./StatusBar";
import { useQueriesStore } from "../../stores/queries";
import type { QueryTab } from "../../types/ui";
import { isReadOnlySql } from "../../utils/sql";

function EmptyResults({
  tab,
}: {
  tab: Pick<QueryTab, "running" | "error" | "stats">;
}) {
  if (tab.running) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-[11px] text-muted">
        <Spinner />
        <span>Executing…</span>
      </div>
    );
  }
  if (tab.error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center text-[11px] text-faint">
        <Icon name="alert" size={16} />
        <span>Query failed — see the error above.</span>
      </div>
    );
  }
  if (tab.stats) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center text-[11px] text-muted">
        <Icon name="check" size={16} className="text-success" />
        <span className="text-[12px] text-fg">
          {tab.stats.canceled ? "Query canceled" : "Statement completed"}
        </span>
        {tab.stats.rowsAffected !== null ? (
          <span>
            Rows affected:{" "}
            <span className="font-mono text-fg">{tab.stats.rowsAffected}</span>
          </span>
        ) : null}
        <span className="text-[10.5px] text-faint">
          {tab.stats.durationMs} ms · no result set returned
        </span>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
      <Icon name="table" size={18} className="text-faint" />
      <div className="text-[12px] text-muted">No results yet</div>
      <div className="text-[10.5px] text-faint">
        Run the selection or statement at the cursor with{" "}
        <span className="font-mono text-fg/80">⌘↵</span>
      </div>
      <div className="text-[10px] text-faint">
        Double-click a table in the sidebar to run{" "}
        <span className="font-mono">SELECT * LIMIT 100</span>
      </div>
    </div>
  );
}

export function ResultsPane() {
  const tab = useQueriesStore(
    useShallow((state) => {
      const active =
        state.tabs.find((item) => item.id === state.activeTabId) ?? state.tabs[0];
      if (!active) return null;
      return {
        id: active.id,
        queryId: active.queryId,
        running: active.running,
        canceling: active.canceling,
        columns: active.columns,
        batches: active.batches,
        rowCount: active.rowCount,
        stats: active.stats,
        error: active.error,
        lastExecutedSql: active.lastExecutedSql,
      };
    }),
  );
  const clearTabError = useQueriesStore((state) => state.clearTabError);

  const readOnly = useMemo(
    () => (tab?.lastExecutedSql ? isReadOnlySql(tab.lastExecutedSql) : true),
    [tab?.lastExecutedSql],
  );

  if (!tab) {
    return <div className="flex h-full items-center justify-center text-[11px] text-faint" />;
  }

  const stats = tab.stats;
  const truncatedMutating = !!stats?.truncated && !readOnly;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {tab.error ? (
        <ErrorBanner error={tab.error} onDismiss={() => clearTabError(tab.id)} />
      ) : null}

      {truncatedMutating && stats ? (
        <div className="flex shrink-0 items-start gap-2 border-b border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
          <Icon name="alert" className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <span className="font-semibold">Truncated at {stats.rowCap} rows.</span>{" "}
            The statement was aborted when the row cap was reached. It is not read-only, so
            changes may be incomplete or not committed.
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-hidden">
        {tab.columns.length > 0 ? (
          <ResultsGrid key={tab.id} tab={tab} />
        ) : (
          <EmptyResults tab={tab} />
        )}
      </div>

      <StatusBar tab={tab} />
    </div>
  );
}

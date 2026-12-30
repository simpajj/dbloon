import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type {
  ColumnMeta,
  DbDriver,
  QueryBatch,
  QueryStats,
} from "../../bindings";
import {
  useTabEditability,
  type EditabilityState,
} from "../../hooks/useEditability";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import type { QueryTab } from "../../types/ui";
import { hasStagedChanges } from "../../utils/edits";
import { isReadOnlySql } from "../../utils/sql";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { CommitReviewModal } from "./CommitReviewModal";
import { ErrorBanner } from "./ErrorBanner";
import { ExplainView } from "./ExplainView";
import { LocalSqlBar } from "./LocalSqlBar";
import { QuickFilterBar } from "./QuickFilterBar";
import { ResultsGrid } from "./ResultsGrid";
import { StatusBar } from "./StatusBar";

const NO_COLUMNS: ColumnMeta[] = [];
const NO_EDITABILITY: EditabilityState = {
  editable: false,
  loading: false,
  reason: "Local SQL results are read-only.",
  target: null,
  table: null,
  relation: null,
  sourceColumns: null,
};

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
            <span className="tabular-nums text-fg">{tab.stats.rowsAffected}</span>
          </span>
        ) : null}
        <span className="text-[10.5px] tabular-nums text-faint">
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
        <span className="tabular-nums text-fg/80">⌘↵</span>
      </div>
      <div className="text-[10px] text-faint">
        Double-click a table in the sidebar to run{" "}
        <span>SELECT * LIMIT 100</span>
      </div>
    </div>
  );
}

export function ResultsPane() {
  const tab = useQueriesStore(
    useShallow((state) => {
      const active = state.tabs.find((item) => item.id === state.activeTabId);
      if (!active) return null;
      return {
        id: active.id,
        connectionId: active.connectionId,
        databaseName: active.databaseName,
        queryId: active.queryId,
        running: active.running,
        canceling: active.canceling,
        columns: active.columns,
        virtualColumns: active.virtualColumns,
        batches: active.batches,
        rowCount: active.rowCount,
        localSql: active.localSql,
        stats: active.stats,
        error: active.error,
        lastExecutedSql: active.lastExecutedSql,
        quickFilter: active.quickFilter,
        quickFilterBaseSql: active.quickFilterBaseSql,
        quickFilterHistory: active.quickFilterHistory,
        profileBars: active.profileBars,
        localFilters: active.localFilters,
        edits: active.edits,
        stagedInserts: active.stagedInserts,
        stagedDeletes: active.stagedDeletes,
        reviewOpen: active.reviewOpen,
        explain: active.explain,
        resultView: active.resultView,
        runKind: active.runKind,
        lastQueryParams: active.lastQueryParams,
        watch: active.watch,
        watchHighlights: active.watchHighlights,
        exportState: active.exportState,
      };
    }),
  );
  const clearTabError = useQueriesStore((state) => state.clearTabError);
  const setReviewOpen = useQueriesStore((state) => state.setReviewOpen);
  const setResultView = useQueriesStore((state) => state.setResultView);
  const openLocalSql = useQueriesStore((state) => state.openLocalSql);
  const closeLocalSql = useQueriesStore((state) => state.closeLocalSql);

  const driver: DbDriver = useConnectionsStore((state) => {
    if (!tab?.connectionId) return "postgres";
    return state.configs.find((config) => config.id === tab.connectionId)?.driver ?? "postgres";
  });

  const editability = useTabEditability({
    connectionId: tab?.connectionId ?? null,
    databaseName: tab?.databaseName ?? null,
    sql: tab?.lastExecutedSql ?? null,
    columns: tab?.columns ?? NO_COLUMNS,
    running: tab?.running ?? false,
  });

  const localResult = tab?.localSql.result ?? null;
  const activeSql = localResult
    ? tab?.localSql.sql ?? null
    : tab?.lastExecutedSql ?? null;
  const readOnly = useMemo(
    () => (activeSql ? isReadOnlySql(activeSql) : true),
    [activeSql],
  );
  const localBatch = useMemo<QueryBatch | null>(() => {
    if (!tab || !localResult) return null;
    return {
      queryId: `${tab.id}:local`,
      batchIndex: 0,
      rows: localResult.rows,
    };
  }, [tab?.id, localResult]);
  const localStats = useMemo<QueryStats | null>(() => {
    if (!tab || !localResult) return null;
    return {
      queryId: tab.queryId ?? "",
      rowsReturned: localResult.rows.length,
      rowsAffected: null,
      durationMs: localResult.durationMs,
      canceled: false,
      truncated: localResult.truncated,
      rowCap: localResult.rows.length,
    };
  }, [tab?.queryId, localResult]);
  const batches = tab?.batches;
  const baseRows = useMemo(
    () => (batches ? batches.flatMap((batch) => batch.rows) : []),
    [batches],
  );

  if (!tab) {
    return <div className="flex h-full items-center justify-center text-[11px] text-faint" />;
  }

  const localResultActive = localResult !== null;
  const displayColumns = localResult ? localResult.columns : tab.columns;
  const displayBatches = localResult
    ? localBatch
      ? [localBatch]
      : []
    : tab.batches;
  const displayRowCount = localResult ? localResult.rows.length : tab.rowCount;
  const displayStats = localResult ? localStats : tab.stats;
  const stats = displayStats;
  const truncatedMutating = !!stats?.truncated && !readOnly;
  const localSqlText = tab.localSql.sql.trim() || tab.lastExecutedSql;
  const gridTab = localResult
    ? {
        ...tab,
        columns: localResult.columns,
        virtualColumns: [],
        batches: displayBatches,
        rowCount: displayRowCount,
        stats: displayStats,
        lastExecutedSql: localSqlText,
        localFilters: [],
        edits: {},
        stagedInserts: [],
        stagedDeletes: [],
        watchHighlights: null,
      }
    : tab;
  const statusTab = localResult
    ? {
        ...tab,
        rowCount: displayRowCount,
        stats: displayStats,
        lastExecutedSql: localSqlText,
      }
    : tab;
  const gridEditability = localResultActive ? NO_EDITABILITY : editability;
  const explainView = tab.resultView === "explain";
  const explainRunning = tab.running && tab.runKind === "explain";
  const showResultTabs =
    tab.explain !== null || explainRunning || tab.resultView === "explain";

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {tab.error ? (
        <ErrorBanner error={tab.error} onDismiss={() => clearTabError(tab.id)} />
      ) : null}

      {showResultTabs ? (
        <div
          role="tablist"
          aria-label="Results views"
          className="flex h-7 shrink-0 items-center gap-1 border-b border-border bg-panel2 px-2"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab.resultView === "results"}
            className={`flex h-full items-center gap-1 border-b-2 px-2 text-[10.5px] ${
              tab.resultView === "results"
                ? "border-accent text-fg"
                : "border-transparent text-muted hover:text-fg"
            }`}
            onClick={() => setResultView(tab.id, "results")}
          >
            <Icon name="table" size={10} />
            Results
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab.resultView === "explain"}
            className={`flex h-full items-center gap-1 border-b-2 px-2 text-[10.5px] ${
              tab.resultView === "explain"
                ? "border-accent text-fg"
                : "border-transparent text-muted hover:text-fg"
            }`}
            onClick={() => setResultView(tab.id, "explain")}
          >
            <Icon name="explain" size={10} />
            Explain
          </button>
          {explainRunning ? (
            <span className="ml-1 flex items-center gap-1 text-[10px] text-muted">
              <Spinner />
              {tab.canceling ? "Canceling…" : "Building plan…"}
            </span>
          ) : null}
          {tab.explain ? (
            <span className="ml-auto truncate text-[9.5px] tabular-nums text-faint">
              {tab.explain.driver === "sqlite"
                ? "EXPLAIN QUERY PLAN"
                : tab.explain.analyzed
                  ? "EXPLAIN ANALYZE"
                  : "EXPLAIN"}
            </span>
          ) : null}
        </div>
      ) : null}

      {truncatedMutating && stats && !explainView ? (
        <div className="flex shrink-0 items-start gap-2 border-b border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
          <Icon name="alert" className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <span className="font-semibold">Truncated at {stats.rowCap} rows.</span>{" "}
            The statement was aborted when the row cap was reached. It is not read-only, so
            changes may be incomplete or not committed.
          </div>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {!explainView && tab.localSql.open ? (
          <LocalSqlBar
            key={`${tab.id}:local`}
            tabId={tab.id}
            state={tab.localSql}
          />
        ) : !explainView && tab.lastExecutedSql ? (
          <QuickFilterBar
            key={tab.id}
            tabId={tab.id}
            sql={tab.lastExecutedSql}
            baseSql={tab.quickFilterBaseSql}
            appliedFilter={tab.quickFilter}
            history={tab.quickFilterHistory}
            connectionId={tab.connectionId}
            databaseName={tab.databaseName}
            driver={driver}
            running={tab.running}
          />
        ) : null}
        <div className="min-h-0 flex-1 overflow-hidden">
          {explainView ? (
            <ExplainView
              plan={tab.explain}
              running={explainRunning}
              canceling={tab.canceling}
              error={tab.error}
            />
          ) : displayColumns.length > 0 ? (
            <ResultsGrid
              key={tab.id}
              tabId={tab.id}
              tab={gridTab}
              editability={gridEditability}
              driver={driver}
              localSqlEnabled={
                !tab.running && tab.columns.length > 0 && tab.rowCount > 0
              }
              localSqlOpen={tab.localSql.open}
              localResultActive={localResultActive}
              onToggleLocalSql={() => {
                if (tab.localSql.open) {
                  closeLocalSql(tab.id);
                } else {
                  openLocalSql(tab.id);
                }
              }}
            />
          ) : (
            <EmptyResults tab={tab} />
          )}
        </div>
      </div>

      <StatusBar
        tab={statusTab}
        columnCount={displayColumns.length}
        view={tab.resultView}
        plan={tab.explain}
        runKind={tab.runKind}
      />

      {tab.reviewOpen &&
      !explainView &&
      !localResultActive &&
      tab.connectionId &&
      editability.editable &&
      editability.target &&
      hasStagedChanges(tab) ? (
        <CommitReviewModal
          tabId={tab.id}
          connectionId={tab.connectionId}
          databaseName={tab.databaseName}
          target={editability.target}
          edits={tab.edits}
          stagedInserts={tab.stagedInserts}
          stagedDeletes={tab.stagedDeletes}
          rows={baseRows}
          driver={driver}
          onClose={() => setReviewOpen(tab.id, false)}
        />
      ) : null}
    </div>
  );
}

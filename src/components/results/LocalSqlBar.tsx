import { useEffect, useRef } from "react";
import type { LocalSqlState } from "../../types/ui";
import { runLocalSqlQuery, useQueriesStore } from "../../stores/queries";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function LocalSqlBar({
  tabId,
  state,
}: {
  tabId: string;
  state: LocalSqlState;
}) {
  const setLocalSqlText = useQueriesStore((store) => store.setLocalSqlText);
  const closeLocalSql = useQueriesStore((store) => store.closeLocalSql);
  const resetLocalResult = useQueriesStore((store) => store.resetLocalResult);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [tabId]);

  const busy = state.preparing || state.running;
  const result = state.result;
  const rowCount = result?.rows.length ?? 0;

  return (
    <div
      className="flex min-h-8 shrink-0 items-center gap-1.5 border-b border-border bg-panel px-2 py-1 text-[10.5px] text-muted"
      title="Query the already-loaded results with local SQL (in-memory SQLite, no remote query)"
    >
      <span className="flex shrink-0 items-center gap-1 text-[9px] font-semibold uppercase tracking-[0.08em] text-accent">
        <Icon name="code" size={10} />
        Local SQL
      </span>
      <div className="min-w-0 flex-1">
        <input
          ref={inputRef}
          className={`input h-[22px] w-full font-mono text-[10.5px] ${
            state.error ? "border-danger/60" : ""
          }`}
          value={state.sql}
          placeholder="SELECT * FROM results WHERE ..."
          spellCheck={false}
          autoComplete="off"
          disabled={state.running}
          aria-label="Local result SQL"
          title="Press ⌘↵ to run against the in-memory result snapshot"
          onChange={(event) => {
            setLocalSqlText(tabId, event.target.value);
          }}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey
            ) {
              event.preventDefault();
              void runLocalSqlQuery(tabId);
            } else if (event.key === "Escape") {
              event.preventDefault();
              closeLocalSql(tabId);
            }
          }}
        />
      </div>
      <button
        type="button"
        className="btn h-[20px] shrink-0 px-1.5 text-[10px]"
        disabled={busy || state.sql.trim().length === 0}
        title="Run local SQL against the in-memory snapshot (⌘↵)"
        onClick={() => void runLocalSqlQuery(tabId)}
      >
        {busy ? (
          <Spinner />
        ) : (
          <Icon name="play" size={9} />
        )}
        Run
      </button>
      {state.error ? (
        <span
          className="max-w-[28%] shrink-0 truncate text-[10px] text-danger"
          role="alert"
          title={state.error.message}
        >
          {state.error.message}
        </span>
      ) : null}
      {result ? (
        <span className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-accent/30 bg-accent/10 px-1.5 py-[1px] text-[9.5px] tabular-nums text-fg">
          <span className="font-semibold text-accent">Local</span>
          <span className="text-faint">·</span>
          <span>
            {rowCount} {rowCount === 1 ? "row" : "rows"}
          </span>
          <span className="text-faint">·</span>
          <span>{formatDuration(result.durationMs)}</span>
          {result.truncated ? (
            <span className="text-warn" title="Local SQL reached the row cap">
              · truncated
            </span>
          ) : null}
          <button
            type="button"
            className="ml-0.5 rounded-[3px] px-1 py-[1px] text-[9.5px] text-accent hover:bg-accent/15"
            title="Restore the original remote result set without re-querying"
            onClick={() => resetLocalResult(tabId)}
          >
            Reset
          </button>
        </span>
      ) : null}
      <button
        type="button"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg"
        title="Close Local SQL and drop the in-memory snapshot"
        aria-label="Close Local SQL"
        onClick={() => closeLocalSql(tabId)}
      >
        <Icon name="x" size={10} />
      </button>
    </div>
  );
}

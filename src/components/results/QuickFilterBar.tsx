import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { DbDriver } from "../../bindings";
import { runQueryExecute } from "../../hooks/useQueryExecution";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import {
  findCachedRelationColumns,
  getSchemaTree,
  useSchemaTreeStore,
} from "../../stores/schemaTree";
import {
  analyzeQuickFilterQuery,
  buildQuickFilterSql,
  QUICK_FILTER_FOCUS_EVENT,
} from "../../utils/quickFilter";
import { quoteIdentifier } from "../../utils/sql";
import { Icon } from "../common/Icons";

function columnSuggestionValue(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) ? name : quoteIdentifier(name);
}

export function QuickFilterBar({
  tabId,
  sql,
  baseSql,
  appliedFilter,
  history,
  connectionId,
  databaseName,
  driver,
  running,
}: {
  tabId: string;
  sql: string | null;
  baseSql: string | null;
  appliedFilter: string;
  history: string[];
  connectionId: string | null;
  databaseName: string | null;
  driver: DbDriver;
  running: boolean;
}) {
  const setQuickFilter = useQueriesStore((state) => state.setQuickFilter);
  const clearQuickFilter = useQueriesStore((state) => state.clearQuickFilter);
  const updateSql = useQueriesStore((state) => state.updateSql);
  const configDatabase = useConnectionsStore((state) => {
    if (!connectionId) return null;
    const config = state.configs.find((item) => item.id === connectionId);
    return config?.driver === "postgres" ? config.database : null;
  });
  const effectiveDatabase =
    driver === "sqlite" ? "main" : (databaseName ?? configDatabase);
  const tree = useSchemaTreeStore((state) =>
    connectionId
      ? getSchemaTree(state, connectionId, effectiveDatabase)
      : undefined,
  );

  const analysis = useMemo(
    () =>
      sql
        ? analyzeQuickFilterQuery(sql)
        : {
            ok: false as const,
            reason: "Run a simple single-table SELECT to use the quick filter.",
          },
    [sql],
  );
  const eligible = analysis.ok;
  const disabledReason = analysis.ok
    ? running
      ? "Wait for the running query to finish before changing the filter."
      : null
    : analysis.reason;

  const cachedColumns = useMemo(() => {
    if (!analysis.ok || !connectionId) return [];
    return findCachedRelationColumns(
      tree,
      analysis.schema,
      analysis.table,
      driver,
    );
  }, [analysis, connectionId, tree, driver]);

  const [draft, setDraft] = useState(appliedFilter);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  useEffect(() => {
    setDraft(appliedFilter);
    setError(null);
  }, [tabId, appliedFilter]);

  useEffect(() => {
    if (!eligible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.altKey &&
        !event.shiftKey &&
        (event.key.toLowerCase() === "f" || event.code === "KeyF")
      ) {
        event.preventDefault();
        event.stopPropagation();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [eligible]);

  useEffect(() => {
    if (!eligible) return;
    const onFocusRequest = () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener(QUICK_FILTER_FOCUS_EVENT, onFocusRequest);
    return () =>
      window.removeEventListener(QUICK_FILTER_FOCUS_EVENT, onFocusRequest);
  }, [eligible]);

  const focusInput = () => {
    if (!eligible) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  };

  const applyFilter = () => {
    if (!eligible || running) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      if (appliedFilter || baseSql) {
        clearAndRun();
      }
      return;
    }
    const base = baseSql ?? sql;
    if (!base) {
      setError("No base query is available for quick filtering.");
      return;
    }
    const result = buildQuickFilterSql(base, trimmed);
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    setError(null);
    setDraft(result.filter);
    setQuickFilter(tabId, {
      filter: result.filter,
      baseSql: base,
      sql: result.sql,
      addToHistory: true,
    });
    void runQueryExecute(tabId, result.sql, { preserveQuickFilter: true });
  };

  const clearAndRun = () => {
    if (!eligible || running) return;
    setError(null);
    if (baseSql) {
      const restore = baseSql;
      setDraft("");
      clearQuickFilter(tabId);
      updateSql(tabId, restore);
      void runQueryExecute(tabId, restore);
      return;
    }
    if (appliedFilter && sql) {
      const result = buildQuickFilterSql(sql, "");
      if (!result.ok) {
        setError(result.reason);
        return;
      }
      setDraft("");
      clearQuickFilter(tabId);
      updateSql(tabId, result.sql);
      void runQueryExecute(tabId, result.sql);
      return;
    }
    setDraft("");
  };

  const showClear = draft.length > 0 || appliedFilter.length > 0;
  const placeholder = "Filter (e.g. status = 'active' AND id > 10)";
  const suggestionItems = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ key: string; value: string; label: string }> = [];
    for (const column of cachedColumns) {
      const value = columnSuggestionValue(column.name);
      if (seen.has(value)) continue;
      seen.add(value);
      items.push({
        key: `col:${column.name}`,
        value,
        label: `${column.typeName}${column.primaryKey ? " · PK" : ""}${
          column.nullable === false ? " · NOT NULL" : ""
        }`,
      });
    }
    for (const entry of history) {
      const trimmed = entry.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      items.push({ key: `hist:${trimmed}`, value: trimmed, label: "Recent filter" });
    }
    return items;
  }, [cachedColumns, history]);

  return (
    <div
      className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-panel px-2 text-[10.5px] text-muted"
      title={disabledReason ?? undefined}
    >
      <button
        type="button"
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-accent disabled:cursor-default disabled:opacity-45 disabled:hover:bg-transparent"
        title={
          disabledReason
            ? disabledReason
            : "Quick filter (⌘⌥F or / in grid)"
        }
        aria-label="Focus quick filter"
        disabled={!eligible}
        onClick={focusInput}
      >
        <Icon name="filter" size={11} />
      </button>
      <span
        className="shrink-0 font-mono text-[9px] font-semibold uppercase tracking-[0.08em] text-faint"
        aria-hidden
      >
        WHERE
      </span>
      <div className="min-w-0 flex-1">
        <input
          ref={inputRef}
          className={`input h-[22px] w-full font-mono text-[10.5px] ${
            error ? "border-danger/60" : ""
          } ${!eligible ? "opacity-60" : ""}`}
          value={draft}
          placeholder={placeholder}
          list={eligible ? listId : undefined}
          spellCheck={false}
          autoComplete="off"
          disabled={!eligible || running}
          title={
            disabledReason
              ? disabledReason
              : "Press Enter to apply the WHERE filter and re-run; clear with ×"
          }
          aria-label="Quick filter WHERE expression"
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              applyFilter();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDraft(appliedFilter);
              setError(null);
              event.currentTarget.blur();
            }
          }}
        />
        {eligible ? (
          <datalist id={listId}>
            {suggestionItems.map((item) => (
              <option key={item.key} value={item.value}>
                {item.label}
              </option>
            ))}
          </datalist>
        ) : null}
      </div>
      {error ? (
        <span
          className="max-w-[34%] shrink-0 truncate text-[10px] text-danger"
          title={error}
          role="alert"
        >
          {error}
        </span>
      ) : null}
      {showClear ? (
        <button
          type="button"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg disabled:cursor-default disabled:opacity-45"
          title={
            appliedFilter
              ? "Clear quick filter and re-run the unfiltered query"
              : "Clear filter draft"
          }
          aria-label="Clear quick filter"
          disabled={!eligible || running}
          onClick={clearAndRun}
        >
          <Icon name="x" size={10} />
        </button>
      ) : null}
    </div>
  );
}

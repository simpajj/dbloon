import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CellValue,
  ColumnMeta,
  ConnectionId,
  DbDriver,
  ForeignKeyMeta,
  QueryRequest,
} from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { queryCancel, queryExecute } from "../../api/query";
import { getForeignKeys } from "../../stores/schemaTree";
import { formatCellValue } from "../../utils/cell";
import {
  buildForeignKeyLookupSql,
  findForeignKeyForColumn,
  formatForeignKeyTarget,
} from "../../utils/foreignKeys";
import { generateUuidV4 } from "../../utils/uuid";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";

export type ForeignKeyPeekTarget = {
  driver: DbDriver;
  connectionId: ConnectionId;
  databaseName: string | null;
  foreignKey: ForeignKeyMeta;
  value: CellValue;
};

type RowState = {
  sql: string;
  loading: boolean;
  columns: ColumnMeta[];
  row: CellValue[] | null;
  error: string | null;
};

type NestedForeignKeyState = {
  key: string;
  foreignKeys: ForeignKeyMeta[];
};

const NULL_CELL: CellValue = { type: "null" };

function nestedForeignKeysForColumns(
  state: NestedForeignKeyState,
  key: string,
  columns: ColumnMeta[],
  driver: DbDriver,
): Array<ForeignKeyMeta | null> {
  if (state.key !== key) {
    return new Array<ForeignKeyMeta | null>(columns.length).fill(null);
  }
  return columns.map((column) =>
    findForeignKeyForColumn(state.foreignKeys, column.name, driver),
  );
}

export function ForeignKeyPeek({
  stack,
  onPeek,
  onBack,
  onClose,
  onOpenInNewTab,
}: {
  stack: ForeignKeyPeekTarget[];
  onPeek: (target: ForeignKeyPeekTarget) => void;
  onBack: () => void;
  onClose: () => void;
  onOpenInNewTab: (target: ForeignKeyPeekTarget, sql: string) => void;
}) {
  const target = stack[stack.length - 1];
  const [rowState, setRowState] = useState<RowState>({
    sql: "",
    loading: false,
    columns: [],
    row: null,
    error: null,
  });
  const [nestedState, setNestedState] = useState<NestedForeignKeyState>({
    key: "",
    foreignKeys: [],
  });
  // Each peek run waits for the previous snapshot query to finish releasing the
  // connection's single in-flight slot before starting the next one. This also
  // prevents React StrictMode's dev-only setup/cleanup/setup cycle from
  // racing two queries on the same connection.
  const previousRunRef = useRef<Promise<void>>(Promise.resolve());

  const query = useMemo(() => {
    if (!target) return { sql: null as string | null, error: "No referenced row selected." };
    try {
      const sql = buildForeignKeyLookupSql(
        target.driver,
        target.foreignKey,
        target.value,
      );
      if (!sql) {
        return {
          sql: null as string | null,
          error: "NULL values have no referenced row.",
        };
      }
      return { sql, error: null };
    } catch (error) {
      return {
        sql: null as string | null,
        error:
          error instanceof Error
            ? error.message
            : "Could not encode the foreign-key value as a SQL literal.",
      };
    }
  }, [target]);

  const referencedSchema = target?.foreignKey.referencedSchema ?? null;
  const referencedTable = target?.foreignKey.referencedTable ?? "";
  const connectionId = target?.connectionId ?? "";
  const databaseName = target?.databaseName ?? null;
  const targetKey = target
    ? `${connectionId}\u0000${databaseName ?? ""}\u0000${referencedSchema ?? ""}\u0000${referencedTable}`
    : "";

  // Reset nested metadata immediately when navigating to another table.
  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setNestedState({ key: targetKey, foreignKeys: [] });
    getForeignKeys(connectionId, referencedSchema, referencedTable, databaseName)
      .then((foreignKeys) => {
        if (!cancelled) setNestedState({ key: targetKey, foreignKeys });
      })
      .catch(() => {
        if (!cancelled) setNestedState({ key: targetKey, foreignKeys: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [target, targetKey, connectionId, referencedSchema, referencedTable, databaseName]);

  useEffect(() => {
    if (!target) return;
    const sql = query.sql;
    if (!sql) {
      setRowState({
        sql: "",
        loading: false,
        columns: [],
        row: null,
        error: query.error,
      });
      return;
    }

    let cancelled = false;
    let finished = false;
    let timerFired = false;
    let queryId: string | null = null;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const previousRun = previousRunRef.current;
    previousRunRef.current = settled;

    // Defer one tick so StrictMode's immediate mount cleanup cancels before any
    // query is sent, while target changes wait for the previous run to settle.
    const startTimer = window.setTimeout(() => {
      timerFired = true;
      void (async () => {
        try {
          await previousRun.catch(() => undefined);
          if (cancelled) return;

          queryId = generateUuidV4();
          const request: QueryRequest = {
            queryId,
            connectionId: target.connectionId,
            databaseName: target.databaseName,
            sql,
            rowCap: 1,
            params: null,
            recordHistory: null,
          };
          let columns: ColumnMeta[] = [];
          const rows: CellValue[][] = [];

          setRowState({
            sql,
            loading: true,
            columns: [],
            row: null,
            error: null,
          });

          try {
            await queryExecute(request, (event) => {
              if (cancelled) return;
              switch (event.type) {
                case "started":
                  columns = event.columns;
                  setRowState({
                    sql,
                    loading: true,
                    columns,
                    row: null,
                    error: null,
                  });
                  break;
                case "batch":
                  for (const row of event.batch.rows) rows.push(row);
                  break;
                case "finished":
                  finished = true;
                  setRowState({
                    sql,
                    loading: false,
                    columns,
                    row: rows[0] ?? null,
                    error: null,
                  });
                  break;
                case "failed":
                  finished = true;
                  setRowState({
                    sql,
                    loading: false,
                    columns,
                    row: null,
                    error: normalizeAppError(event.error).message,
                  });
                  break;
              }
            });
            if (!finished && !cancelled) {
              setRowState({
                sql,
                loading: false,
                columns,
                row: null,
                error: "Referenced-row query ended without a result.",
              });
            }
          } catch (error) {
            if (!cancelled) {
              finished = true;
              setRowState({
                sql,
                loading: false,
                columns,
                row: null,
                error: normalizeAppError(error).message,
              });
            }
          }
        } finally {
          resolveSettled();
        }
      })();
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      if (!timerFired) {
        resolveSettled();
        return;
      }
      if (queryId && !finished) {
        void queryCancel(queryId).catch(() => undefined);
      }
    };
  }, [target, query.sql, query.error]);

  if (!target) return null;

  const activeRow = rowState.sql === query.sql ? rowState : null;
  const columns = activeRow?.columns ?? [];
  const row = activeRow?.row ?? null;
  const nestedByColumn = nestedForeignKeysForColumns(
    nestedState,
    targetKey,
    columns,
    target.driver,
  );

  return (
    <aside
      className="absolute inset-y-0 right-0 z-40 flex w-[440px] max-w-[84%] flex-col border-l border-border-strong bg-panel shadow-[-10px_0_28px_rgba(0,0,0,0.28)]"
      aria-label="Referenced row peek"
    >
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {stack.length > 1 ? (
            <button
              type="button"
              className="btn btn-ghost btn-icon h-5 w-5 shrink-0"
              title="Back to previous referenced row"
              aria-label="Back to previous referenced row"
              onClick={onBack}
            >
              <Icon name="chevronRight" size={10} className="rotate-180" />
            </button>
          ) : null}
          <Icon name="arrowUpRight" size={11} className="shrink-0 text-accent" />
          <span className="truncate font-mono text-[11.5px] font-semibold">
            {formatForeignKeyTarget(target.foreignKey)}
          </span>
          <span className="shrink-0 text-[10px] text-faint">
            {stack.length > 1 ? `depth ${stack.length}` : "referenced row"}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="btn btn-ghost h-[20px] px-1.5 text-[10px]"
            disabled={!query.sql}
            title="Open this lookup query in a new query tab and run it"
            onClick={() => {
              if (query.sql) onOpenInNewTab(target, query.sql);
            }}
          >
            <Icon name="arrowUpRight" size={10} />
            Open in New Tab
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon h-5 w-5 shrink-0"
            title="Close referenced row peek"
            aria-label="Close referenced row peek"
            onClick={onClose}
          >
            <Icon name="x" size={10} />
          </button>
        </div>
      </div>

      <div
        className="shrink-0 truncate border-b border-border px-2.5 py-1 font-mono text-[9.5px] text-muted"
        title={query.sql ?? query.error ?? ""}
      >
        {query.sql ?? query.error}
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {!query.sql ? (
          <div className="flex items-start gap-1.5 p-2.5 text-[11px] text-danger">
            <Icon name="alert" size={11} className="mt-0.5 shrink-0" />
            <span>{query.error}</span>
          </div>
        ) : !activeRow || activeRow.loading ? (
          <div className="flex items-center gap-2 p-2.5 text-[11px] text-muted">
            <Spinner /> Loading referenced row…
          </div>
        ) : activeRow.error ? (
          <div className="flex items-start gap-1.5 p-2.5 text-[11px] text-danger">
            <Icon name="alert" size={11} className="mt-0.5 shrink-0" />
            <span className="break-words">{activeRow.error}</span>
          </div>
        ) : row === null ? (
          <div className="p-2.5 text-[11px] italic text-faint">
            No referenced row found.
          </div>
        ) : (
          <div className="grid grid-cols-[minmax(84px,auto)_minmax(0,1fr)] text-[11px]">
            {columns.map((column, colIndex) => {
              const cell = row[colIndex] ?? NULL_CELL;
              const nestedForeignKey = nestedByColumn[colIndex] ?? null;
              const canNavigate =
                nestedForeignKey !== null && cell.type !== "null";
              const isNull = cell.type === "null";
              const isEmptyText = cell.type === "text" && cell.value === "";
              const displayText = isNull
                ? "NULL"
                : isEmptyText
                  ? '""'
                  : formatCellValue(cell);
              const navigate = () => {
                if (!canNavigate || !nestedForeignKey) return;
                onPeek({
                  driver: target.driver,
                  connectionId: target.connectionId,
                  databaseName: target.databaseName,
                  foreignKey: nestedForeignKey,
                  value: cell,
                });
              };
              return (
                <div key={`${column.name}-${colIndex}`} className="contents">
                  <div
                    className="border-b border-r border-border/60 bg-panel2 px-2 py-1 font-mono text-[10px] text-muted"
                    title={column.typeName}
                  >
                    <span className="block truncate">{column.name}</span>
                  </div>
                  <div
                    className={`flex min-w-0 items-start gap-1 border-b border-border/50 px-2 py-1 font-mono text-[11px] ${
                      canNavigate ? "cursor-pointer hover:bg-[var(--hover)]" : ""
                    }`}
                    title={
                      canNavigate
                        ? "⌘-click or use the arrow to peek the next referenced row"
                        : displayText
                    }
                    onClick={(event) => {
                      if (event.metaKey) navigate();
                    }}
                  >
                    <span
                      className={`min-w-0 flex-1 whitespace-pre-wrap break-all ${
                        isNull
                          ? "italic text-faint"
                          : isEmptyText
                            ? "text-faint"
                            : ""
                      }`}
                    >
                      {displayText}
                    </span>
                    {canNavigate ? (
                      <button
                        type="button"
                        className="mt-[1px] flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-accent/85 hover:bg-[var(--active)] hover:text-accent"
                        title={`Peek ${formatForeignKeyTarget(nestedForeignKey!)}`}
                        aria-label={`Peek referenced row in ${formatForeignKeyTarget(nestedForeignKey!)}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          navigate();
                        }}
                      >
                        <Icon name="arrowUpRight" size={9} />
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}

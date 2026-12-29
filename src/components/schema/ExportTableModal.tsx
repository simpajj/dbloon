import { useEffect, useMemo, useState } from "react";
import type {
  AppError,
  ColumnMeta,
  ConnectionId,
  ExportFormat,
  RelationInfo,
} from "../../bindings";
import { chooseExportDestination } from "../../api/export";
import { normalizeAppError } from "../../api/invoke";
import { runTableExport } from "../../hooks/useTableExport";
import { getRelationInfo } from "../../stores/schemaTree";
import type { SchemaTreeNode } from "../../types/ui";
import {
  buildTableExportQuery,
  type TableExportQueryField,
} from "../../utils/exportTable";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";
import { ErrorBanner } from "../results/ErrorBanner";

const FORMAT_OPTIONS: Array<{ value: ExportFormat; label: string }> = [
  { value: "csv", label: "CSV" },
  { value: "json", label: "JSON" },
  { value: "jsonl", label: "JSONL" },
];

const EMPTY_COLUMNS: ColumnMeta[] = [];

export function ExportTableModal({
  connectionId,
  databaseName = null,
  node,
  schemaHint,
  onClose,
}: {
  connectionId: ConnectionId;
  databaseName?: string | null;
  node: SchemaTreeNode;
  schemaHint: string | null;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [relation, setRelation] = useState<RelationInfo | null>(null);
  const [columnsState, setColumnsState] = useState<
    "loading" | "loaded" | "error"
  >("loading");
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [where, setWhere] = useState("");
  const [orderBy, setOrderBy] = useState("");
  const [limit, setLimit] = useState("");
  const [dialogError, setDialogError] = useState<AppError | null>(null);
  const [choosing, setChoosing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setColumnsState("loading");
    setLoadError(null);
    setRelation(null);
    setDialogError(null);
    getRelationInfo(connectionId, schemaHint, node.name, databaseName)
      .then((info) => {
        if (cancelled) return;
        setRelation(info);
        const initial: Record<string, boolean> = {};
        for (const column of info.columns) initial[column.name] = true;
        setSelected(initial);
        setColumnsState("loaded");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(normalizeAppError(error));
        setColumnsState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, databaseName, schemaHint, node.name, reloadKey]);

  const columns = relation?.columns ?? EMPTY_COLUMNS;
  const selectedColumns = useMemo(
    () =>
      columns
        .filter((column) => selected[column.name])
        .map((column) => column.name),
    [columns, selected],
  );
  const effectiveSchema = relation?.schema ?? schemaHint;

  const query = useMemo(() => {
    if (!relation || columnsState !== "loaded") return null;
    return buildTableExportQuery({
      schema: effectiveSchema,
      table: relation.name,
      columns: selectedColumns,
      where,
      orderBy,
      limit,
    });
  }, [
    relation,
    columnsState,
    effectiveSchema,
    selectedColumns,
    where,
    orderBy,
    limit,
  ]);

  const errorsByField = useMemo(() => {
    const map: Partial<Record<TableExportQueryField, string>> = {};
    if (query) {
      for (const error of query.errors) {
        if (!map[error.field]) map[error.field] = error.message;
      }
    }
    return map;
  }, [query]);

  const allSelected =
    columns.length > 0 && columns.every((column) => selected[column.name]);
  const noneSelected = columns.every((column) => !selected[column.name]);
  const canExport =
    columnsState === "loaded" &&
    relation !== null &&
    query !== null &&
    query.sql !== null &&
    query.errors.length === 0 &&
    !choosing;

  const setAllColumns = (checked: boolean) => {
    const next: Record<string, boolean> = {};
    for (const column of columns) next[column.name] = checked;
    setSelected(next);
  };

  const handleExport = async () => {
    if (!relation || !query?.sql || query.errors.length > 0 || choosing) return;
    setChoosing(true);
    setDialogError(null);
    try {
      const destinationPath = await chooseExportDestination(
        format,
        `${relation.name}.${format}`,
        "Export Table Data",
      );
      if (!destinationPath) {
        setChoosing(false);
        return;
      }
      void runTableExport({
        connectionId,
        databaseName,
        tableName: relation.name,
        format,
        sql: query.sql,
        destinationPath,
      });
      onClose();
    } catch (error) {
      setDialogError(normalizeAppError(error));
      setChoosing(false);
    }
  };

  return (
    <Modal
      title={`Export Table Data — ${node.name}`}
      widthClass="w-[540px]"
      onClose={() => {
        if (!choosing) onClose();
      }}
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={choosing}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canExport}
            onClick={() => void handleExport()}
          >
            {choosing ? (
              <Spinner className="border-white/40 border-t-white" />
            ) : (
              <Icon name="download" size={10} />
            )}
            Export…
          </button>
        </>
      }
    >
      {columnsState === "loading" ? (
        <div className="flex items-center gap-2 py-4 text-[11px] text-muted">
          <Spinner /> Loading columns for {node.name}…
        </div>
      ) : columnsState === "error" && loadError ? (
        <div className="space-y-2">
          <div className="overflow-hidden rounded-[5px] border border-danger/40">
            <ErrorBanner error={loadError} />
          </div>
          <button
            type="button"
            className="btn"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            <Icon name="refresh" size={10} />
            Retry
          </button>
        </div>
      ) : relation ? (
        <div className="space-y-3">
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
              Format
            </div>
            <div
              className="inline-flex rounded-[5px] border border-border bg-input p-0.5"
              role="radiogroup"
              aria-label="Export format"
            >
              {FORMAT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={format === option.value}
                  className={`h-[21px] rounded-[4px] px-2.5 text-[10.5px] ${
                    format === option.value
                      ? "bg-accent text-accent-fg"
                      : "text-muted hover:bg-[var(--hover)] hover:text-fg"
                  }`}
                  onClick={() => setFormat(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                Columns ({selectedColumns.length}/{columns.length})
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="btn btn-ghost h-[18px] px-1.5 text-[10px]"
                  disabled={allSelected}
                  onClick={() => setAllColumns(true)}
                >
                  All
                </button>
                <button
                  type="button"
                  className="btn btn-ghost h-[18px] px-1.5 text-[10px]"
                  disabled={noneSelected}
                  onClick={() => setAllColumns(false)}
                >
                  None
                </button>
              </div>
            </div>
            <div className="max-h-[142px] overflow-auto rounded-[5px] border border-border bg-input p-1">
              {columns.map((column) => (
                <label
                  key={column.name}
                  className="flex cursor-default items-center gap-1.5 rounded-[3px] px-1 py-0.5 text-[11px] hover:bg-[var(--hover)]"
                  title={`${column.name} — ${column.typeName}${
                    column.primaryKey ? " · primary key" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={!!selected[column.name]}
                    onChange={(event) =>
                      setSelected((previous) => ({
                        ...previous,
                        [column.name]: event.target.checked,
                      }))
                    }
                  />
                  <span className="min-w-0 flex-1 truncate font-mono">
                    {column.name}
                  </span>
                  <span className="max-w-[128px] shrink-0 truncate font-mono text-[9.5px] text-faint">
                    {column.typeName}
                  </span>
                  {column.primaryKey ? (
                    <span className="shrink-0 rounded-[3px] border border-border px-1 font-mono text-[8.5px] text-muted">
                      PK
                    </span>
                  ) : null}
                </label>
              ))}
            </div>
            {errorsByField.columns ? (
              <div className="mt-1 text-[10px] text-danger">
                {errorsByField.columns}
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-[1fr_110px] gap-2">
            <label className="block">
              <span className="mb-1 block text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                WHERE clause (optional)
              </span>
              <input
                className="input h-[24px] font-mono text-[11px]"
                value={where}
                onChange={(event) => setWhere(event.target.value)}
                placeholder="status = 'active'"
                spellCheck={false}
              />
              {errorsByField.where ? (
                <span className="mt-1 block text-[10px] text-danger">
                  {errorsByField.where}
                </span>
              ) : null}
            </label>
            <label className="block">
              <span className="mb-1 block text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                Limit
              </span>
              <input
                className="input h-[24px] font-mono text-[11px]"
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
                placeholder="All rows"
                inputMode="numeric"
                spellCheck={false}
              />
              {errorsByField.limit ? (
                <span className="mt-1 block text-[10px] text-danger">
                  {errorsByField.limit}
                </span>
              ) : null}
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
              ORDER BY (optional)
            </span>
            <input
              className="input h-[24px] font-mono text-[11px]"
              value={orderBy}
              onChange={(event) => setOrderBy(event.target.value)}
              placeholder="created_at DESC"
              spellCheck={false}
            />
            {errorsByField.orderBy ? (
              <span className="mt-1 block text-[10px] text-danger">
                {errorsByField.orderBy}
              </span>
            ) : null}
          </label>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                SQL preview
              </span>
              <span className="text-[9.5px] text-faint">
                Blank limit exports all rows
              </span>
            </div>
            <pre className="max-h-[118px] overflow-auto whitespace-pre-wrap break-all rounded-[5px] border border-border bg-input px-2 py-1.5 font-mono text-[10.5px] text-fg/90">
              {query?.sql ?? "—"}
            </pre>
          </div>

          {dialogError ? (
            <div className="overflow-hidden rounded-[5px] border border-danger/40">
              <ErrorBanner error={dialogError} />
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}

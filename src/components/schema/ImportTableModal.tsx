import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AppError,
  ColumnMeta,
  ConnectionId,
  DbDriver,
  ExportFormat,
  ImportErrorMode,
  ImportPreview,
  ImportRequest,
  ImportResult,
  RelationInfo,
} from "../../bindings";
import {
  chooseImportSourceFile,
  importPreviewFile,
  tableImport,
} from "../../api/import";
import { normalizeAppError } from "../../api/invoke";
import { queryCancel } from "../../api/query";
import { generateUuidV4 } from "../../utils/uuid";
import { getRelationInfo } from "../../stores/schemaTree";
import type { SchemaTreeNode } from "../../types/ui";
import {
  autoMapColumns,
  buildColumnMappings,
  canUseFastCopy,
  importFileBasename,
  inferImportFormat,
  mappedPreviewColumns,
  mappedPreviewRows,
} from "../../utils/importTable";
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

function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const totalSeconds = Math.floor(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function ImportTableModal({
  connectionId,
  databaseName = null,
  node,
  schemaHint,
  driver,
  onClose,
  onPreviewTable,
}: {
  connectionId: ConnectionId;
  databaseName?: string | null;
  node: SchemaTreeNode;
  schemaHint: string | null;
  driver: DbDriver;
  onClose: () => void;
  onPreviewTable: () => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const [relation, setRelation] = useState<RelationInfo | null>(null);
  const [targetState, setTargetState] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const [targetError, setTargetError] = useState<AppError | null>(null);
  const [targetReloadKey, setTargetReloadKey] = useState(0);

  const [sourcePath, setSourcePath] = useState<string | null>(null);
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [hasHeader, setHasHeader] = useState(true);
  const [delimiter, setDelimiter] = useState(",");
  const [choosing, setChoosing] = useState(false);
  const [fileError, setFileError] = useState<AppError | null>(null);

  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewState, setPreviewState] = useState<
    "idle" | "loading" | "loaded" | "error"
  >("idle");
  const [previewError, setPreviewError] = useState<AppError | null>(null);
  const [previewReloadKey, setPreviewReloadKey] = useState(0);

  const [mapping, setMapping] = useState<Record<number, string | null>>({});
  const [onError, setOnError] = useState<ImportErrorMode>("rollback");
  const [useCopy, setUseCopy] = useState(true);

  const [phase, setPhase] = useState<"idle" | "running" | "done">("idle");
  const [canceling, setCanceling] = useState(false);
  const [activeQueryId, setActiveQueryId] = useState<string | null>(null);
  const [rowsProcessed, setRowsProcessed] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [runError, setRunError] = useState<AppError | null>(null);
  const startedAtRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    setTargetState("loading");
    setTargetError(null);
    setRelation(null);
    getRelationInfo(connectionId, schemaHint, node.name, databaseName)
      .then((info) => {
        if (cancelled) return;
        setRelation(info);
        setTargetState("loaded");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setTargetError(normalizeAppError(error));
        setTargetState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, databaseName, schemaHint, node.name, targetReloadKey]);

  useEffect(() => {
    if (!sourcePath) {
      setPreview(null);
      setPreviewState("idle");
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewState("loading");
    setPreviewError(null);
    setPreview(null);
    const timer = window.setTimeout(() => {
      importPreviewFile({
        sourcePath,
        format,
        hasHeader: format === "csv" ? hasHeader : false,
        delimiter: format === "csv" ? delimiter : null,
        limit: 20,
      })
        .then((next) => {
          if (cancelled) return;
          setPreview(next);
          setPreviewState("loaded");
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setPreviewError(normalizeAppError(error));
          setPreviewState("error");
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sourcePath, format, hasHeader, delimiter, previewReloadKey]);

  const columns = relation?.columns ?? EMPTY_COLUMNS;
  const autoMapSignature = useMemo(() => {
    if (!preview) return null;
    return `${preview.columns.join("\u0000")}\u0001${columns
      .map((column) => column.name)
      .join("\u0000")}`;
  }, [preview, columns]);
  const lastAutoMapRef = useRef<string | null>(null);

  useEffect(() => {
    if (!preview || targetState !== "loaded" || autoMapSignature === null) return;
    if (lastAutoMapRef.current === autoMapSignature) return;
    lastAutoMapRef.current = autoMapSignature;
    setMapping(autoMapColumns(preview.columns, columns));
  }, [preview, targetState, autoMapSignature, columns]);

  useEffect(() => {
    if (phase !== "running") return;
    const timer = window.setInterval(() => {
      if (startedAtRef.current !== null) {
        setElapsedMs(Date.now() - startedAtRef.current);
      }
    }, 200);
    return () => window.clearInterval(timer);
  }, [phase]);

  const mappedColumns = useMemo(
    () =>
      preview
        ? mappedPreviewColumns(preview.columns, mapping, columns)
        : [],
    [preview, mapping, columns],
  );
  const mappedRows = useMemo(
    () =>
      preview ? mappedPreviewRows(preview.rows, mappedColumns) : [],
    [preview, mappedColumns],
  );
  const targetUsage = useMemo(() => {
    const usage = new Map<string, number>();
    for (const [key, target] of Object.entries(mapping)) {
      if (target) usage.set(target, Number(key));
    }
    return usage;
  }, [mapping]);

  const effectiveSchema = relation?.schema ?? schemaHint ?? null;
  const previewFiles = previewState === "loaded" && preview !== null;
  const canNextFromStep1 =
    sourcePath !== null &&
    previewFiles &&
    preview !== null &&
    preview.columns.length > 0;
  const canNextFromStep2 =
    targetState === "loaded" &&
    previewFiles &&
    mappedColumns.length > 0;
  const canImport =
    phase !== "running" &&
    targetState === "loaded" &&
    relation !== null &&
    previewFiles &&
    mappedColumns.length > 0 &&
    sourcePath !== null;
  const copyOptionVisible = driver === "postgres" && format === "csv";
  const copyEligible = canUseFastCopy(driver, format, onError);

  const handleChooseFile = async () => {
    if (choosing || phase === "running") return;
    setChoosing(true);
    setFileError(null);
    try {
      const path = await chooseImportSourceFile();
      if (!path) return;
      setSourcePath(path);
      const inferred = inferImportFormat(path);
      if (inferred) setFormat(inferred);
      setStep(1);
    } catch (error) {
      setFileError(normalizeAppError(error));
    } finally {
      setChoosing(false);
    }
  };

  const handleImport = async () => {
    if (
      !canImport ||
      !relation ||
      !preview ||
      !sourcePath ||
      mappedColumns.length === 0
    ) {
      return;
    }
    const queryId = generateUuidV4();
    const effectiveUseCopy = copyEligible && useCopy;
    const request: ImportRequest = {
      queryId,
      connectionId,
      databaseName: databaseName ?? null,
      schema: effectiveSchema,
      table: relation.name,
      sourcePath,
      format,
      hasHeader: format === "csv" ? hasHeader : false,
      delimiter: format === "csv" ? delimiter : null,
      columnMapping: buildColumnMappings(preview.columns, mapping),
      mode: effectiveUseCopy ? "useCopy" : "transactional",
      onError,
    };

    setActiveQueryId(queryId);
    setPhase("running");
    setCanceling(false);
    setRowsProcessed(0);
    setElapsedMs(0);
    setResult(null);
    setRunError(null);
    startedAtRef.current = Date.now();

    try {
      const outcome = await tableImport(request, (progress) => {
        if (progress.queryId !== queryId) return;
        setRowsProcessed(progress.rowsProcessed);
        setElapsedMs((previous) => Math.max(previous, progress.elapsedMs));
      });
      setResult(outcome);
      setElapsedMs(outcome.elapsedMs);
      setPhase("done");
    } catch (error) {
      setRunError(normalizeAppError(error));
      setPhase("idle");
    } finally {
      startedAtRef.current = null;
      setActiveQueryId(null);
      setCanceling(false);
    }
  };

  const handleCancelImport = async () => {
    if (phase !== "running" || !activeQueryId || canceling) return;
    setCanceling(true);
    try {
      const found = await queryCancel(activeQueryId);
      if (!found) setCanceling(false);
    } catch {
      setCanceling(false);
    }
  };

  const handleClose = () => {
    if (phase === "running") return;
    onClose();
  };

  const renderFooter = () => {
    if (phase === "running") {
      return (
        <button
          type="button"
          className="btn btn-danger"
          disabled={canceling}
          onClick={() => void handleCancelImport()}
        >
          {canceling ? <Spinner className="border-white/40 border-t-white" /> : null}
          {canceling ? "Canceling…" : "Cancel Import"}
        </button>
      );
    }
    if (phase === "done") {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onPreviewTable}
          >
            <Icon name="play" size={9} />
            Preview Table
          </button>
        </>
      );
    }
    if (step === 1) {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canNextFromStep1}
            onClick={() => setStep(2)}
          >
            Next
          </button>
        </>
      );
    }
    if (step === 2) {
      return (
        <>
          <button type="button" className="btn" onClick={() => setStep(1)}>
            Back
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canNextFromStep2}
            onClick={() => setStep(3)}
          >
            Next
          </button>
        </>
      );
    }
    return (
      <>
        <button type="button" className="btn" onClick={() => setStep(2)}>
          Back
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canImport}
          onClick={() => void handleImport()}
        >
          <Icon name="upload" size={10} />
          Import
        </button>
      </>
    );
  };

  return (
    <Modal
      title={`Import Data — ${node.name}`}
      widthClass="w-[720px]"
      onClose={handleClose}
      footer={renderFooter()}
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted">
          {[
            { n: 1 as const, label: "File & Format" },
            { n: 2 as const, label: "Column Mapping" },
            { n: 3 as const, label: "Preview & Import" },
          ].map((item, index) => (
            <span key={item.n} className="flex items-center gap-1.5">
              {index > 0 ? <Icon name="chevronRight" size={9} /> : null}
              <span
                className={
                  step === item.n
                    ? "font-semibold text-fg"
                    : step > item.n
                      ? "text-accent"
                      : "text-faint"
                }
              >
                {item.n}. {item.label}
              </span>
            </span>
          ))}
        </div>

        {step === 1 ? (
          <div className="space-y-3">
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                Source file
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={choosing || phase === "running"}
                  onClick={() => void handleChooseFile()}
                >
                  {choosing ? <Spinner /> : <Icon name="upload" size={10} />}
                  {sourcePath ? "Change File…" : "Choose File…"}
                </button>
                <div
                  className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-muted"
                  title={sourcePath ?? undefined}
                >
                  {sourcePath ? importFileBasename(sourcePath) : "No file selected"}
                </div>
              </div>
              {sourcePath ? (
                <div className="mt-1 truncate font-mono text-[9.5px] text-faint" title={sourcePath}>
                  {sourcePath}
                </div>
              ) : null}
              {fileError ? (
                <div className="mt-2 overflow-hidden rounded-[5px] border border-danger/40">
                  <ErrorBanner error={fileError} />
                </div>
              ) : null}
            </div>

            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                Format
              </div>
              <div
                className="inline-flex rounded-[5px] border border-border bg-input p-0.5"
                role="radiogroup"
                aria-label="Import format"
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

            {format === "csv" ? (
              <div className="flex flex-wrap items-end gap-4">
                <label className="flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={hasHeader}
                    onChange={(event) => setHasHeader(event.target.checked)}
                  />
                  <span>First row contains headers</span>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                    Delimiter
                  </span>
                  <input
                    className="input h-[24px] w-[96px] font-mono text-[11px]"
                    value={delimiter}
                    maxLength={2}
                    onChange={(event) => setDelimiter(event.target.value)}
                    placeholder=","
                    spellCheck={false}
                    title="Single character delimiter; use \t for tab"
                  />
                </label>
              </div>
            ) : null}

            {sourcePath ? (
              <div>
                {previewState === "loading" ? (
                  <div className="flex items-center gap-2 text-[11px] text-muted">
                    <Spinner /> Reading file preview…
                  </div>
                ) : previewState === "error" && previewError ? (
                  <div className="space-y-2">
                    <div className="overflow-hidden rounded-[5px] border border-danger/40">
                      <ErrorBanner error={previewError} />
                    </div>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setPreviewReloadKey((key) => key + 1)}
                    >
                      <Icon name="refresh" size={10} />
                      Retry
                    </button>
                  </div>
                ) : previewFiles && preview ? (
                  <div className="rounded-[5px] border border-border bg-input px-2 py-1.5 text-[10.5px] text-muted">
                    Detected <span className="tabular-nums text-fg">{preview.columns.length}</span>{" "}
                    {preview.columns.length === 1 ? "column/key" : "columns/keys"}
                    {preview.columns.length > 0 ? (
                      <>
                        {" "}
                        · <span className="font-mono text-fg/90">{preview.columns.join(", ")}</span>
                      </>
                    ) : null}
                    {preview.rows.length === 0 ? " · no rows found" : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-2">
            {targetState === "loading" ? (
              <div className="flex items-center gap-2 py-3 text-[11px] text-muted">
                <Spinner /> Loading target columns for {node.name}…
              </div>
            ) : targetState === "error" && targetError ? (
              <div className="space-y-2">
                <div className="overflow-hidden rounded-[5px] border border-danger/40">
                  <ErrorBanner error={targetError} />
                </div>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setTargetReloadKey((key) => key + 1)}
                >
                  <Icon name="refresh" size={10} />
                  Retry
                </button>
              </div>
            ) : previewFiles && preview ? (
              <>
                <div className="flex items-center justify-between gap-2 text-[10px] text-muted">
                  <span>
                    Map source fields to{" "}
                    <span className="font-mono text-fg">{relation?.name ?? node.name}</span>
                    {" "}columns. Unmapped fields are skipped.
                  </span>
                  <span className="tabular-nums">
                    {mappedColumns.length}/{preview.columns.length} mapped
                  </span>
                </div>
                <div className="max-h-[300px] overflow-auto rounded-[5px] border border-border bg-input p-1">
                  {preview.columns.map((sourceName, sourceIndex) => {
                    const selected = mapping[sourceIndex] ?? "";
                    return (
                      <div
                        key={`${sourceIndex}-${sourceName}`}
                        className="flex items-center gap-2 rounded-[3px] px-1.5 py-1 text-[11px] hover:bg-[var(--hover)]"
                      >
                        <span className="w-[34px] shrink-0 text-right font-mono text-[9.5px] text-faint">
                          #{sourceIndex + 1}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate font-mono"
                          title={sourceName}
                        >
                          {sourceName}
                        </span>
                        <Icon name="chevronRight" size={9} className="shrink-0 text-faint" />
                        <select
                          className="input h-[23px] w-[230px] shrink-0 text-[11px]"
                          value={selected}
                          aria-label={`Target column for ${sourceName}`}
                          onChange={(event) => {
                            const value = event.target.value;
                            setMapping((previous) => ({
                              ...previous,
                              [sourceIndex]: value === "" ? null : value,
                            }));
                          }}
                        >
                          <option value="">Skip</option>
                          {columns.map((column) => {
                            const owner = targetUsage.get(column.name);
                            const usedByOther =
                              owner !== undefined && owner !== sourceIndex;
                            return (
                              <option
                                key={column.name}
                                value={column.name}
                                disabled={usedByOther}
                              >
                                {column.name} — {column.typeName}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    );
                  })}
                </div>
                {mappedColumns.length === 0 ? (
                  <div className="text-[10.5px] text-danger">
                    Map at least one source field to continue.
                  </div>
                ) : null}
              </>
            ) : (
              <div className="text-[11px] text-muted">
                Choose a source file first.
              </div>
            )}
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-3">
            {phase === "done" && result ? (
              <div
                role="status"
                className={`flex items-start gap-2 rounded-[5px] border px-2.5 py-2 ${
                  result.canceled
                    ? "border-warn/40 bg-warn/10"
                    : "border-success/35 bg-success/10"
                }`}
              >
                <Icon
                  name={result.canceled ? "alert" : "check"}
                  size={12}
                  className={`mt-0.5 shrink-0 ${
                    result.canceled ? "text-warn" : "text-success"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[11.5px] font-medium">
                    {result.canceled
                      ? "Import canceled — all changes rolled back"
                      : `Imported ${result.rowsImported.toLocaleString()} ${
                          result.rowsImported === 1 ? "row" : "rows"
                        } into ${relation?.name ?? node.name}`}
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-[10px] text-muted">
                    {!result.canceled && result.rowsSkipped > 0 ? (
                      <span>
                        {result.rowsSkipped.toLocaleString()} skipped
                      </span>
                    ) : null}
                    <span>{formatElapsed(result.elapsedMs)}</span>
                    <span>
                      {result.usedCopy
                        ? "Server-side COPY FROM STDIN"
                        : "Transactional INSERT"}
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              <>
                {mappedColumns.length > 0 && preview ? (
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                        Mapped preview
                      </span>
                      <span className="text-[9.5px] text-faint">
                        {preview.rows.length === 0
                          ? "No sample rows"
                          : `First ${preview.rows.length} source ${
                              preview.rows.length === 1 ? "row" : "rows"
                            }${preview.truncated ? " (file has more)" : ""}`}
                      </span>
                    </div>
                    <div className="max-h-[168px] overflow-auto rounded-[5px] border border-border bg-input">
                      <table className="w-full border-collapse text-left font-mono text-[10.5px]">
                        <thead className="sticky top-0 bg-panel2 text-[9.5px] uppercase tracking-[0.06em] text-muted">
                          <tr>
                            {mappedColumns.map((column) => (
                              <th
                                key={`${column.sourceIndex}-${column.targetColumn}`}
                                className="border-b border-border px-2 py-1 font-semibold"
                              >
                                <div className="truncate normal-case">
                                  {column.targetColumn}
                                </div>
                                <div className="truncate text-[9px] font-normal normal-case text-faint">
                                  {column.sourceName}
                                </div>
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {mappedRows.length > 0 ? (
                            mappedRows.map((row, rowIndex) => (
                              <tr
                                key={rowIndex}
                                className="border-b border-border/50 last:border-b-0"
                              >
                                {row.map((value, columnIndex) => (
                                  <td
                                    key={columnIndex}
                                    className="max-w-[220px] truncate px-2 py-1"
                                    title={value ?? "NULL"}
                                  >
                                    {value === null ? (
                                      <span className="text-faint">NULL</span>
                                    ) : value === "" ? (
                                      <span className="text-faint">""</span>
                                    ) : (
                                      value
                                    )}
                                  </td>
                                ))}
                              </tr>
                            ))
                          ) : (
                            <tr>
                              <td
                                colSpan={mappedColumns.length}
                                className="px-2 py-2 text-[10.5px] text-faint"
                              >
                                No sample rows in preview.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-danger">
                    No columns are mapped. Go back and map at least one source field.
                  </div>
                )}

                <div className="space-y-2 rounded-[5px] border border-border bg-input px-2.5 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-[11px]">
                      <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-muted">
                        On row error
                      </span>
                      <select
                        className="input h-[23px] text-[11px]"
                        value={onError}
                        disabled={phase === "running"}
                        aria-label="On row error"
                        onChange={(event) =>
                          setOnError(event.target.value as ImportErrorMode)
                        }
                      >
                        <option value="rollback">Roll back entire import</option>
                        <option value="skip">Skip failing rows</option>
                      </select>
                    </label>
                    {onError === "skip" ? (
                      <span className="text-[9.5px] text-faint">
                        Uses per-row savepoints; slow but keeps good rows.
                      </span>
                    ) : null}
                  </div>

                  {copyOptionVisible ? (
                    <div className="border-t border-border pt-2">
                      <label className="flex items-start gap-2 text-[11px]">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={copyEligible && useCopy}
                          disabled={!copyEligible || phase === "running"}
                          onChange={(event) => setUseCopy(event.target.checked)}
                        />
                        <span>
                          <span className="font-medium">Fast server-side COPY</span>
                          <span className="block text-[10px] text-muted">
                            Streams CSV through PostgreSQL{" "}
                            <span className="font-mono">COPY … FROM STDIN</span>
                            {copyEligible
                              ? " in one transaction."
                              : " (requires rollback on error)."}
                          </span>
                        </span>
                      </label>
                    </div>
                  ) : null}
                </div>

                {phase === "running" ? (
                  <div className="rounded-[5px] border border-border bg-panel2 px-2.5 py-2">
                    <div className="flex items-center gap-2 text-[11px]">
                      <Spinner />
                      <span className="font-medium">
                        Importing into {relation?.name ?? node.name}…
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] tabular-nums text-muted">
                      <span>{rowsProcessed.toLocaleString()} rows processed</span>
                      <span>{formatElapsed(elapsedMs)} elapsed</span>
                    </div>
                  </div>
                ) : null}

                {runError ? (
                  <div className="overflow-hidden rounded-[5px] border border-danger/40">
                    <ErrorBanner error={runError} />
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

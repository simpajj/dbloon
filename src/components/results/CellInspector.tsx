import { useEffect, useMemo, useRef, useState } from "react";
import type { CellValue, ColumnMeta, DbDriver } from "../../bindings";
import {
  formatJsonSqlPath,
  parseJsonLossless,
  type JsonNode,
  type JsonPathSegment,
} from "../../utils/jsonPath";
import { Icon } from "../common/Icons";
import { base64DecodedLength, cellCopyText, formatCellValue } from "../../utils/cell";
import { copyTextToClipboard } from "../../utils/clipboard";

function pathKey(path: readonly JsonPathSegment[]): string {
  return JSON.stringify(path);
}

function jsonNodePreview(node: JsonNode): string {
  switch (node.kind) {
    case "null":
      return "null";
    case "boolean":
      return node.value ? "true" : "false";
    case "number":
      return node.raw;
    case "string": {
      const rendered = JSON.stringify(node.value);
      return rendered.length > 180 ? `${rendered.slice(0, 180)}…` : rendered;
    }
    case "array":
      return node.items.length === 0
        ? "[]"
        : `${node.items.length} ${node.items.length === 1 ? "item" : "items"}`;
    case "object":
      return node.entries.length === 0
        ? "{}"
        : `${node.entries.length} ${node.entries.length === 1 ? "key" : "keys"}`;
  }
}

function JsonTreeNode({
  node,
  path,
  label,
  depth,
  canAct,
  expanded,
  onToggle,
  onPromote,
  onCopySql,
}: {
  node: JsonNode;
  path: JsonPathSegment[];
  label: string | null;
  depth: number;
  canAct: boolean;
  expanded: Set<string>;
  onToggle: (key: string) => void;
  onPromote: (path: JsonPathSegment[]) => void;
  onCopySql: (path: JsonPathSegment[]) => void;
}) {
  const key = pathKey(path);
  const isContainer = node.kind === "array" || node.kind === "object";
  const canExpand =
    (node.kind === "array" && node.items.length > 0) ||
    (node.kind === "object" && node.entries.length > 0);
  const isExpanded = isContainer && canExpand && expanded.has(key);
  const valueTone =
    node.kind === "null"
      ? "italic text-faint"
      : node.kind === "boolean"
        ? "text-accent"
        : node.kind === "number"
          ? "text-warn"
          : node.kind === "string"
            ? "text-success"
            : "text-muted";

  return (
    <div>
      <div
        className={`group/json-row flex min-h-[21px] items-center gap-1 rounded-[3px] px-1 ${
          canExpand ? "cursor-pointer hover:bg-[var(--hover)]" : ""
        }`}
        style={{ paddingLeft: depth * 12 + 4 }}
        onClick={() => {
          if (canExpand) onToggle(key);
        }}
      >
        {canExpand ? (
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">
            <Icon name={isExpanded ? "chevronDown" : "chevronRight"} size={9} />
          </span>
        ) : (
          <span className="h-3.5 w-3.5 shrink-0" />
        )}
        {label !== null ? (
          <span className="shrink-0 text-[10px] font-semibold text-fg/80">
            {label}
            <span className="font-normal text-faint">:</span>
          </span>
        ) : null}
        <span
          className={`min-w-0 truncate font-mono text-[10.5px] ${valueTone}`}
          title={
            node.kind === "string" || node.kind === "number"
              ? node.raw
              : undefined
          }
        >
          {isContainer && isExpanded
            ? node.kind === "array"
              ? "[…]"
              : "{…}"
            : jsonNodePreview(node)}
        </span>
        {canAct ? (
          <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-1">
            <button
              type="button"
              className="flex h-4 w-4 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg"
              title="Promote to column"
              aria-label="Promote to column"
              onClick={(event) => {
                event.stopPropagation();
                onPromote(path);
              }}
            >
              <Icon name="column" size={9} />
              <span className="sr-only">Promote to column</span>
            </button>
            <button
              type="button"
              className="flex h-4 w-4 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg"
              title="Copy SQL path"
              aria-label="Copy SQL path"
              onClick={(event) => {
                event.stopPropagation();
                onCopySql(path);
              }}
            >
              <Icon name="code" size={9} />
              <span className="sr-only">Copy SQL path</span>
            </button>
          </span>
        ) : null}
      </div>
      {isExpanded && node.kind === "object"
        ? node.entries.map((entry, index) => (
            <JsonTreeNode
              key={`${key}:${entry.key}:${index}`}
              node={entry.value}
              path={[...path, entry.key]}
              label={entry.key}
              depth={depth + 1}
              canAct
              expanded={expanded}
              onToggle={onToggle}
              onPromote={onPromote}
              onCopySql={onCopySql}
            />
          ))
        : null}
      {isExpanded && node.kind === "array"
        ? node.items.map((item, index) => (
            <JsonTreeNode
              key={`${key}:${index}`}
              node={item}
              path={[...path, index]}
              label={`[${index}]`}
              depth={depth + 1}
              canAct
              expanded={expanded}
              onToggle={onToggle}
              onPromote={onPromote}
              onCopySql={onCopySql}
            />
          ))
        : null}
    </div>
  );
}

export function CellInspector({
  column,
  cell,
  driver,
  sourceColumnName,
  basePath = [],
  onPromote,
  onClose,
}: {
  column: ColumnMeta;
  cell: CellValue;
  driver: DbDriver;
  sourceColumnName?: string;
  basePath?: JsonPathSegment[];
  onPromote?: (path: JsonPathSegment[]) => void;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set([pathKey([])]),
  );
  const timerRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const resolvedSourceColumn = sourceColumnName?.trim() || column.name;

  const jsonNode = useMemo(() => {
    if (cell.type !== "json" && cell.type !== "text") return null;
    return parseJsonLossless(cell.value);
  }, [cell]);

  useEffect(() => {
    setCopied(false);
    setFeedback(null);
    setExpanded(new Set([pathKey([])]));
  }, [cell, column]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  const showFeedback = (message: string) => {
    setFeedback(message);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => setFeedback(null), 1600);
  };

  const handleCopy = async () => {
    const text = cell.type === "null" ? "NULL" : cellCopyText(cell);
    try {
      await copyTextToClipboard(text);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  };

  const togglePath = (key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const combinedPath = (relativePath: readonly JsonPathSegment[]): JsonPathSegment[] => [
    ...basePath,
    ...relativePath,
  ];

  const handlePromote = (relativePath: JsonPathSegment[]) => {
    if (!onPromote) return;
    onPromote(combinedPath(relativePath));
    showFeedback("Promoted to grid column");
  };

  const handleCopySql = async (relativePath: JsonPathSegment[]) => {
    const expression = formatJsonSqlPath(
      driver,
      resolvedSourceColumn,
      combinedPath(relativePath),
    );
    try {
      await copyTextToClipboard(expression);
      showFeedback("Copied SQL path");
    } catch {
      showFeedback("Copy failed");
    }
  };

  return (
    <aside className="absolute inset-y-0 right-0 z-30 flex w-[360px] max-w-[78%] flex-col border-l border-border-strong bg-panel shadow-[-10px_0_28px_rgba(0,0,0,0.28)]">
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[11.5px] font-semibold">{column.name}</span>
          <span className="shrink-0 rounded-[3px] bg-[var(--subtle-fill)] px-1.5 py-[1px] text-[9.5px] text-muted">
            {column.typeName}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon shrink-0"
          title="Close inspector"
          aria-label="Close inspector"
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-b border-border px-2.5 py-1.5 text-[10px] text-muted">
        <span className="rounded-[3px] bg-[var(--subtle-fill)] px-1.5 py-[1px] text-[9.5px] uppercase text-fg/80">
          {cell.type}
        </span>
        {cell.type === "bytes" ? (
          <span className="tabular-nums">{base64DecodedLength(cell.value)} bytes (base64)</span>
        ) : null}
        {(cell.type === "text" || cell.type === "json" || cell.type === "bytes") ? (
          <span className="tabular-nums">{cell.value.length} chars</span>
        ) : null}
        {column.nullable !== null ? (
          <span>{column.nullable ? "nullable" : "not null"}</span>
        ) : null}
        <button
          type="button"
          className="btn btn-ghost ml-auto h-[19px] px-1.5 text-[10px]"
          onClick={() => void handleCopy()}
        >
          <Icon name={copied ? "check" : "copy"} size={10} />
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      {jsonNode ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2.5 py-1 text-[9.5px] text-faint">
          <span className="truncate">
            JSON tree · click keys to expand; promote or copy a path expression
          </span>
          {feedback ? (
            <span className="shrink-0 text-success">{feedback}</span>
          ) : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 select-text overflow-auto p-2.5">
        {cell.type === "null" ? (
          <span className="font-mono text-[11px] italic text-faint">NULL</span>
        ) : cell.type === "text" && cell.value === "" ? (
          <span className="font-mono text-[11px] italic text-muted">Empty string (0 chars)</span>
        ) : jsonNode ? (
          <div className="rounded-[5px] border border-border bg-panel2/60 py-1">
            <JsonTreeNode
              node={jsonNode}
              path={[]}
              label={null}
              depth={0}
              canAct={basePath.length > 0}
              expanded={expanded}
              onToggle={togglePath}
              onPromote={handlePromote}
              onCopySql={(path) => void handleCopySql(path)}
            />
          </div>
        ) : cell.type === "text" || cell.type === "json" || cell.type === "bytes" ? (
          <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-[1.5] text-fg">
            {cell.value}
          </pre>
        ) : (
          <span className="font-mono text-[12px]">{formatCellValue(cell)}</span>
        )}
      </div>
    </aside>
  );
}

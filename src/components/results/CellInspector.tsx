import { useEffect, useRef, useState } from "react";
import type { CellValue, ColumnMeta } from "../../bindings";
import { Icon } from "../common/Icons";
import { base64DecodedLength, cellCopyText, formatCellValue } from "../../utils/cell";
import { copyTextToClipboard } from "../../utils/clipboard";

export function CellInspector({
  column,
  cell,
  onClose,
}: {
  column: ColumnMeta;
  cell: CellValue;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopied(false);
  }, [cell, column]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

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

      <div className="min-h-0 flex-1 select-text overflow-auto p-2.5">
        {cell.type === "null" ? (
          <span className="font-mono text-[11px] italic text-faint">NULL</span>
        ) : cell.type === "text" && cell.value === "" ? (
          <span className="font-mono text-[11px] italic text-muted">Empty string (0 chars)</span>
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

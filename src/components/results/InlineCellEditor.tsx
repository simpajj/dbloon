import { useEffect, useRef, useState } from "react";
import type { CellValue } from "../../bindings";
import {
  editorTextForCell,
  parseEditorValue,
  type CellEditorKind,
} from "../../utils/edits";

type InlineCellEditorProps = {
  kind: CellEditorKind;
  initialCell: CellValue;
  columnName: string;
  startsNull?: boolean;
  allowDefault?: boolean;
  onCommit: (value: CellValue) => void;
  onDefault?: () => void;
  onCancel: () => void;
};

function defaultTextForKind(kind: CellEditorKind): string {
  switch (kind) {
    case "integer":
      return "0";
    case "number":
      return "0";
    case "decimal":
      return "0";
    case "json":
      return "null";
    case "text":
      return "";
    case "bool":
      return "false";
    case "bytes":
      return "";
  }
}

export function InlineCellEditor({
  kind,
  initialCell,
  columnName,
  startsNull,
  allowDefault = false,
  onCommit,
  onDefault,
  onCancel,
}: InlineCellEditorProps) {
  const startsAsNull = startsNull ?? initialCell.type === "null";
  const [isNull, setIsNull] = useState(startsAsNull);
  const [textValue, setTextValue] = useState(() =>
    initialCell.type === "null"
      ? kind === "bool"
        ? "false"
        : defaultTextForKind(kind)
      : initialCell.type === "bool"
        ? initialCell.value
          ? "true"
          : "false"
        : editorTextForCell(initialCell),
  );
  const [boolValue, setBoolValue] = useState(
    initialCell.type === "bool" ? initialCell.value : false,
  );
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const boolButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isNull) {
      containerRef.current?.focus();
      return;
    }
    if (kind === "bool") {
      boolButtonRef.current?.focus();
      return;
    }
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [isNull, kind]);

  const commit = () => {
    const parsed = parseEditorValue(kind, isNull, textValue, boolValue);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    onCommit(parsed.value);
  };

  const toggleNull = () => {
    setIsNull((previous) => !previous);
    setError(null);
  };

  const toggleBool = () => {
    const next = !boolValue;
    setBoolValue(next);
    setError(null);
    onCommit({ type: "bool", value: next });
  };

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className={`flex h-full min-w-0 items-center gap-1 rounded-[2px] outline-none ${error ? "ring-1 ring-danger" : ""}`}
      title={error ?? `${columnName} editor`}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
          return;
        }
        if (event.key === "Enter") {
          const target = event.target as HTMLElement | null;
          if (target?.tagName === "BUTTON") return;
          event.preventDefault();
          event.stopPropagation();
          commit();
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setError(null);
        }
      }}
    >
      {allowDefault && onDefault ? (
        <button
          type="button"
          className="h-[17px] shrink-0 rounded-[3px] border border-emerald-500/50 bg-emerald-500/15 px-1 font-mono text-[9px] leading-none text-emerald-400 hover:bg-emerald-500/25"
          title="Use column DEFAULT (omit from INSERT)"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setError(null);
            onDefault();
          }}
        >
          DEFAULT
        </button>
      ) : null}
      <button
        type="button"
        className={`h-[17px] shrink-0 rounded-[3px] border px-1 font-mono text-[9px] leading-none ${
          isNull
            ? "border-warn/70 bg-warn/20 text-warn"
            : "border-border bg-bg text-muted hover:text-fg"
        }`}
        title="Toggle SQL NULL"
        onMouseDown={(event) => event.preventDefault()}
        onClick={toggleNull}
      >
        NULL
      </button>
      {isNull ? (
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] italic text-faint">
          NULL
        </span>
      ) : kind === "bool" ? (
        <button
          ref={boolButtonRef}
          type="button"
          className="h-[17px] min-w-0 flex-1 rounded-[3px] border border-border bg-input px-1.5 text-left font-mono text-[11px] text-fg hover:border-border-strong"
          title="Toggle boolean value"
          onMouseDown={(event) => event.preventDefault()}
          onClick={toggleBool}
        >
          {boolValue ? "true" : "false"}
        </button>
      ) : (
        <input
          ref={inputRef}
          className="h-[18px] min-w-0 flex-1 rounded-[3px] border border-accent/70 bg-input px-1 font-mono text-[11px] text-fg outline-none"
          value={textValue}
          spellCheck={false}
          aria-label={`Edit ${columnName}`}
          inputMode={
            kind === "integer"
              ? "numeric"
              : kind === "number" || kind === "decimal"
                ? "decimal"
                : "text"
          }
          onChange={(event) => {
            setTextValue(event.target.value);
            setError(null);
          }}
        />
      )}
      <button
        type="button"
        className="flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg"
        title="Apply edit (Enter)"
        aria-label="Apply cell edit"
        onMouseDown={(event) => event.preventDefault()}
        onClick={commit}
      >
        <span className="text-[10px] leading-none">✓</span>
      </button>
    </div>
  );
}


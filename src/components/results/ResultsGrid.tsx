import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { CellValue, ColumnMeta, QueryBatch } from "../../bindings";
import { Icon } from "../common/Icons";
import { CellInspector } from "./CellInspector";
import type { QueryTab } from "../../types/ui";
import {
  compareCells,
  formatCellValue,
  serializeRows,
  type CopyFormat,
} from "../../utils/cell";
import { copyTextToClipboard } from "../../utils/clipboard";

const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 26;
const ROW_NUM_WIDTH = 42;
const NULL_CELL: CellValue = { type: "null" };

type CellPoint = { row: number; col: number };
type Selection = { anchor: CellPoint; focus: CellPoint };
type SortState = { col: number; dir: "asc" | "desc" } | null;

function getCell(row: CellValue[] | undefined, col: number): CellValue {
  return row?.[col] ?? NULL_CELL;
}

function normalizeSelection(selection: Selection): {
  r1: number;
  r2: number;
  c1: number;
  c2: number;
} {
  return {
    r1: Math.min(selection.anchor.row, selection.focus.row),
    r2: Math.max(selection.anchor.row, selection.focus.row),
    c1: Math.min(selection.anchor.col, selection.focus.col),
    c2: Math.max(selection.anchor.col, selection.focus.col),
  };
}

function defaultColumnWidth(column: ColumnMeta): number {
  const estimated = column.name.length * 7.5 + column.typeName.length * 5.5 + 46;
  return Math.round(Math.max(92, Math.min(260, estimated)));
}

function useFlatRows(batches: QueryBatch[]): {
  rows: CellValue[][];
  version: number;
} {
  const cacheRef = useRef<{
    batches: QueryBatch[];
    rows: CellValue[][];
    version: number;
  }>({ batches: [], rows: [], version: -1 });
  const cache = cacheRef.current;
  let next = cache;

  const prefixMatches =
    cache.batches.length <= batches.length &&
    cache.batches.every((batch, index) => batch === batches[index]);

  if (!prefixMatches) {
    next = {
      batches: batches.slice(),
      rows: batches.flatMap((batch) => batch.rows),
      version: cache.version + 1,
    };
  } else if (cache.batches.length < batches.length) {
    const rows = cache.rows;
    for (let i = cache.batches.length; i < batches.length; i += 1) {
      const batchRows = batches[i].rows;
      for (let j = 0; j < batchRows.length; j += 1) {
        rows.push(batchRows[j]);
      }
    }
    next = {
      batches: batches.slice(),
      rows,
      version: cache.version + 1,
    };
  }

  cacheRef.current = next;
  return { rows: next.rows, version: next.version };
}

export function ResultsGrid({
  tab,
}: {
  tab: Pick<QueryTab, "queryId" | "columns" | "batches">;
}) {
  const columns = tab.columns;
  const flat = useFlatRows(tab.batches);
  const rows = flat.rows;

  const parentRef = useRef<HTMLDivElement>(null);
  const feedbackTimer = useRef<number | null>(null);

  const [sort, setSort] = useState<SortState>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [dragging, setDragging] = useState(false);
  const [colWidths, setColWidths] = useState<number[]>(() =>
    columns.map(defaultColumnWidth),
  );
  const [inspector, setInspector] = useState<{
    cell: CellValue;
    column: ColumnMeta;
  } | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  const columnsKey = useMemo(
    () => columns.map((column) => `${column.name}:${column.typeName}`).join("\u0001"),
    [columns],
  );

  useEffect(() => {
    setSort(null);
    setSelection(null);
    setDragging(false);
    setInspector(null);
    setCopyFeedback(null);
  }, [tab.queryId]);

  useEffect(() => {
    setColWidths(columns.map(defaultColumnWidth));
    setSelection(null);
    setInspector(null);
  }, [columnsKey, columns]);

  useEffect(() => {
    if (!dragging) return;
    const onUp = () => setDragging(false);
    window.addEventListener("pointerup", onUp);
    return () => window.removeEventListener("pointerup", onUp);
  }, [dragging]);

  useEffect(() => {
    return () => {
      if (feedbackTimer.current !== null) {
        window.clearTimeout(feedbackTimer.current);
      }
    };
  }, []);

  const sortedIndices = useMemo(() => {
    const count = rows.length;
    const indices = new Array<number>(count);
    for (let i = 0; i < count; i += 1) indices[i] = i;
    if (!sort) return indices;
    const { col, dir } = sort;
    indices.sort((ia, ib) => {
      const cmp = compareCells(getCell(rows[ia], col), getCell(rows[ib], col), dir);
      return cmp !== 0 ? cmp : ia - ib;
    });
    return indices;
  }, [rows, flat.version, sort]);

  const rowCount = sortedIndices.length;
  const bounds = selection ? normalizeSelection(selection) : null;
  const selectedCount = bounds
    ? (bounds.r2 - bounds.r1 + 1) * (bounds.c2 - bounds.c1 + 1)
    : 0;

  const widthFor = (index: number): number => {
    const width = colWidths[index];
    if (width !== undefined) return width;
    const column = columns[index];
    return column ? defaultColumnWidth(column) : 140;
  };

  const totalWidth =
    ROW_NUM_WIDTH + columns.reduce((sum, _column, index) => sum + widthFor(index), 0);

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 16,
    scrollMargin: HEADER_HEIGHT,
  });

  const openInspector = (displayRow: number, col: number) => {
    const originalRow = sortedIndices[displayRow];
    const column = columns[col];
    if (originalRow === undefined || !column) return;
    setInspector({
      cell: getCell(rows[originalRow], col),
      column,
    });
  };

  const copySelection = async (format: CopyFormat) => {
    if (!bounds || rowCount === 0) return;
    const selected: CellValue[][] = [];
    for (let r = bounds.r1; r <= bounds.r2; r += 1) {
      const originalRow = sortedIndices[r];
      if (originalRow === undefined) continue;
      const source = rows[originalRow];
      const slice: CellValue[] = [];
      for (let c = bounds.c1; c <= bounds.c2; c += 1) {
        slice.push(getCell(source, c));
      }
      selected.push(slice);
    }
    const text = serializeRows(selected, format);
    try {
      await copyTextToClipboard(text);
      setCopyFeedback(
        `Copied ${selected.length}×${bounds.c2 - bounds.c1 + 1} as ${format.toUpperCase()}`,
      );
    } catch {
      setCopyFeedback("Copy failed");
    }
    if (feedbackTimer.current !== null) {
      window.clearTimeout(feedbackTimer.current);
    }
    feedbackTimer.current = window.setTimeout(() => setCopyFeedback(null), 1800);
  };

  const toggleSort = (col: number) => {
    setSort((previous) => {
      if (!previous || previous.col !== col) return { col, dir: "asc" };
      if (previous.dir === "asc") return { col, dir: "desc" };
      return null;
    });
    setSelection(null);
    setInspector(null);
  };

  const beginResize = (event: ReactPointerEvent, colIndex: number) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = widthFor(colIndex);
    const onMove = (moveEvent: PointerEvent) => {
      const nextWidth = Math.max(48, Math.min(720, startWidth + moveEvent.clientX - startX));
      setColWidths((previous) => {
        const copy = columns.map((column, index) =>
          previous[index] ?? defaultColumnWidth(column),
        );
        copy[colIndex] = nextWidth;
        return copy;
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const resetColumnWidth = (colIndex: number) => {
    const column = columns[colIndex];
    if (!column) return;
    setColWidths((previous) => {
      const copy = columns.map((item, index) =>
        previous[index] ?? defaultColumnWidth(item),
      );
      copy[colIndex] = defaultColumnWidth(column);
      return copy;
    });
  };

  const handleCellPointerDown = (
    event: ReactPointerEvent,
    displayRow: number,
    col: number,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    parentRef.current?.focus({ preventScroll: true });
    if (event.shiftKey && selection) {
      setSelection({ anchor: selection.anchor, focus: { row: displayRow, col } });
    } else {
      const point = { row: displayRow, col };
      setSelection({ anchor: point, focus: point });
      setInspector(null);
    }
    setDragging(true);
  };

  const handleCellPointerEnter = (displayRow: number, col: number) => {
    if (!dragging) return;
    setSelection((previous) =>
      previous ? { ...previous, focus: { row: displayRow, col } } : previous,
    );
  };

  const handleRowNumberPointerDown = (
    event: ReactPointerEvent,
    displayRow: number,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    parentRef.current?.focus({ preventScroll: true });
    if (event.shiftKey && selection) {
      const anchorRow = selection.anchor.row;
      setSelection({
        anchor: { row: anchorRow, col: 0 },
        focus: { row: displayRow, col: columns.length - 1 },
      });
    } else {
      setSelection({
        anchor: { row: displayRow, col: 0 },
        focus: { row: displayRow, col: columns.length - 1 },
      });
    }
    setDragging(false);
  };

  const handleGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c") {
      if (bounds) {
        event.preventDefault();
        void copySelection("tsv");
      }
      return;
    }
    if (event.key === "Escape") {
      setSelection(null);
      setInspector(null);
      return;
    }
    if (!selection || !bounds) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;

    let focusRow = selection.focus.row;
    let focusCol = selection.focus.col;
    switch (event.key) {
      case "ArrowUp":
        focusRow = Math.max(0, focusRow - 1);
        break;
      case "ArrowDown":
        focusRow = Math.min(rowCount - 1, focusRow + 1);
        break;
      case "ArrowLeft":
        focusCol = Math.max(0, focusCol - 1);
        break;
      case "ArrowRight":
        focusCol = Math.min(columns.length - 1, focusCol + 1);
        break;
      case "Home":
        focusCol = 0;
        break;
      case "End":
        focusCol = columns.length - 1;
        break;
      case "Enter":
        event.preventDefault();
        openInspector(selection.focus.row, selection.focus.col);
        return;
      default:
        return;
    }
    event.preventDefault();
    const nextFocus = { row: focusRow, col: focusCol };
    if (event.shiftKey) {
      setSelection({ anchor: selection.anchor, focus: nextFocus });
    } else {
      setSelection({ anchor: nextFocus, focus: nextFocus });
    }
    if (focusRow !== selection.focus.row) {
      rowVirtualizer.scrollToIndex(focusRow, { align: "auto" });
    }
  };

  const virtualItems = rowVirtualizer.getVirtualItems();
  const activeSortLabel = sort && columns[sort.col]
    ? `${columns[sort.col].name} ${sort.dir === "asc" ? "↑" : "↓"}`
    : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-panel px-2 text-[10.5px] text-muted">
        <span className="whitespace-nowrap">
          {rowCount} {rowCount === 1 ? "row" : "rows"} × {columns.length}{" "}
          {columns.length === 1 ? "column" : "columns"}
        </span>
        {activeSortLabel ? (
          <span className="truncate whitespace-nowrap">
            · sorted by <span className="font-mono text-fg/85">{activeSortLabel}</span>
          </span>
        ) : null}
        {bounds ? (
          <span className="whitespace-nowrap">
            · {selectedCount} {selectedCount === 1 ? "cell" : "cells"} selected
          </span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {copyFeedback ? (
            <span className="mr-1 whitespace-nowrap text-[10px] text-success">
              {copyFeedback}
            </span>
          ) : null}
          {(["tsv", "csv", "json"] as const).map((format) => (
            <button
              key={format}
              type="button"
              className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
              disabled={!bounds}
              title={`Copy selection as ${format.toUpperCase()}`}
              onClick={() => void copySelection(format)}
            >
              {format === "tsv" ? <Icon name="copy" size={10} /> : null}
              {format.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={parentRef}
          tabIndex={0}
          className="absolute inset-0 overflow-auto outline-none"
          onKeyDown={handleGridKeyDown}
          role="grid"
          aria-label="Query results"
        >
          <div style={{ width: totalWidth, minWidth: "100%" }}>
            <div
              className="sticky top-0 z-20 flex border-b border-border bg-panel2"
              style={{ height: HEADER_HEIGHT, width: totalWidth, minWidth: "100%" }}
              role="row"
            >
              <div
                className="flex shrink-0 items-center justify-center border-r border-border text-[10px] text-faint"
                style={{ width: ROW_NUM_WIDTH, height: HEADER_HEIGHT }}
              >
                #
              </div>
              {columns.map((column, colIndex) => {
                const width = widthFor(colIndex);
                const activeSort = sort && sort.col === colIndex ? sort.dir : null;
                return (
                  <div
                    key={`${column.name}-${colIndex}`}
                    className="relative flex shrink-0 items-center border-r border-border px-1.5"
                    style={{ width, height: HEADER_HEIGHT }}
                    role="columnheader"
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-1 text-left"
                      onClick={() => toggleSort(colIndex)}
                      title={`Sort by ${column.name}${column.primaryKey ? " (primary key)" : ""}`}
                    >
                      <span className="min-w-0 truncate text-[11px] font-semibold">
                        {column.name}
                      </span>
                      <span
                        className="max-w-[84px] shrink-0 truncate rounded-[3px] border border-border bg-bg/60 px-1 font-mono text-[9px] leading-[13px] text-muted"
                        title={`${column.typeName}${column.primaryKey ? " · primary key" : ""}${
                          column.nullable === false ? " · not null" : ""
                        }`}
                      >
                        {column.typeName}
                      </span>
                      {activeSort ? (
                        <span className="ml-auto shrink-0 text-[9px] text-accent">
                          {activeSort === "asc" ? "▲" : "▼"}
                        </span>
                      ) : null}
                    </button>
                    <span
                      className="absolute right-0 top-0 h-full w-[5px] cursor-col-resize hover:bg-accent/60"
                      title="Drag to resize column; double-click to reset"
                      onPointerDown={(event) => beginResize(event, colIndex)}
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        resetColumnWidth(colIndex);
                      }}
                    />
                  </div>
                );
              })}
            </div>

            <div
              style={{
                height: rowVirtualizer.getTotalSize(),
                position: "relative",
                width: totalWidth,
                minWidth: "100%",
              }}
            >
              {virtualItems.map((virtualRow) => {
                const displayRow = virtualRow.index;
                const originalRow = sortedIndices[displayRow];
                if (originalRow === undefined) return null;
                const row = rows[originalRow];
                return (
                  <div
                    key={originalRow}
                    className="absolute left-0 top-0 flex border-b border-border/50 hover:bg-[var(--hover)]"
                    style={{
                      height: ROW_HEIGHT,
                      width: totalWidth,
                      minWidth: "100%",
                      transform: `translateY(${virtualRow.start - HEADER_HEIGHT}px)`,
                    }}
                    role="row"
                  >
                    <div
                      className="flex shrink-0 cursor-default select-none items-center justify-end border-r border-border/60 pr-1.5 font-mono text-[10px] text-faint"
                      style={{ width: ROW_NUM_WIDTH, height: ROW_HEIGHT }}
                      onPointerDown={(event) => handleRowNumberPointerDown(event, displayRow)}
                      title={`Row ${originalRow + 1}`}
                    >
                      {originalRow + 1}
                    </div>
                    {columns.map((column, colIndex) => {
                      const cell = getCell(row, colIndex);
                      const width = widthFor(colIndex);
                      const selected =
                        bounds !== null &&
                        displayRow >= bounds.r1 &&
                        displayRow <= bounds.r2 &&
                        colIndex >= bounds.c1 &&
                        colIndex <= bounds.c2;
                      const isNull = cell.type === "null";
                      const isEmptyText = cell.type === "text" && cell.value === "";
                      const numeric = cell.type === "i64" || cell.type === "f64";
                      const canInspect =
                        cell.type === "text" ||
                        cell.type === "json" ||
                        cell.type === "bytes";
                      const isLarge = canInspect && cell.value.length > 40;
                      const fullDisplayText = isNull
                        ? "NULL"
                        : isEmptyText
                          ? '""'
                          : formatCellValue(cell);
                      const displayText =
                        fullDisplayText.length > 400
                          ? `${fullDisplayText.slice(0, 400)}…`
                          : fullDisplayText;
                      return (
                        <div
                          key={`${column.name}-${colIndex}`}
                          role="gridcell"
                          aria-selected={selected}
                          className={`group/cell relative flex h-full shrink-0 cursor-default items-center overflow-hidden border-r border-border/50 px-2 font-mono text-[11px] ${
                            numeric ? "justify-end" : ""
                          } ${
                            selected
                              ? "bg-[var(--selection)] shadow-[inset_0_0_0_1px_var(--selection-border)]"
                              : ""
                          }`}
                          style={{ width, height: ROW_HEIGHT }}
                          title={
                            isNull
                              ? "NULL"
                              : isEmptyText
                                ? "Empty string"
                                : fullDisplayText.length <= 200
                                  ? fullDisplayText
                                  : "Double-click to inspect"
                          }
                          onPointerDown={(event) =>
                            handleCellPointerDown(event, displayRow, colIndex)
                          }
                          onPointerEnter={() =>
                            handleCellPointerEnter(displayRow, colIndex)
                          }
                          onDoubleClick={(event) => {
                            event.stopPropagation();
                            openInspector(displayRow, colIndex);
                          }}
                        >
                          <span
                            className={`min-w-0 truncate ${
                              isNull
                                ? "italic text-faint"
                                : isEmptyText
                                  ? "text-faint"
                                  : ""
                            }`}
                          >
                            {displayText}
                          </span>
                          {canInspect && (isLarge || selected) ? (
                            <button
                              type="button"
                              className={`ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg ${
                                selected
                                  ? "opacity-100"
                                  : "opacity-0 group-hover/cell:opacity-100"
                              }`}
                              title="Inspect value"
                              aria-label={`Inspect ${column.name} value`}
                              onPointerDown={(event) => event.stopPropagation()}
                              onClick={(event) => {
                                event.stopPropagation();
                                openInspector(displayRow, colIndex);
                              }}
                            >
                              <Icon name="expand" size={9} />
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {inspector ? (
          <CellInspector
            column={inspector.column}
            cell={inspector.cell}
            onClose={() => setInspector(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

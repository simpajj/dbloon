import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type {
  CellValue,
  ColumnMeta,
  DbDriver,
  ForeignKeyMeta,
  QueryBatch,
} from "../../bindings";
import { EXPORT_FORMAT_LABELS } from "../../api/export";
import type { EditabilityState } from "../../hooks/useEditability";
import { useExport } from "../../hooks/useExport";
import { useTableForeignKeys } from "../../hooks/useForeignKeys";
import { runQueryExecute } from "../../hooks/useQueryExecution";
import { useQueriesStore } from "../../stores/queries";
import type { QueryTab } from "../../types/ui";
import { EXPORT_REQUEST_EVENT } from "../../utils/appActions";
import {
  compareCells,
  formatCellValue,
  serializeRows,
  type CopyFormat,
} from "../../utils/cell";
import { copyTextToClipboard } from "../../utils/clipboard";
import {
  toSqlInList,
  toSqlInsert,
  toSqlInsertMultiRow,
  toSqlUpdate,
  toSqlWhere,
  type SqlCoordinate,
} from "../../utils/copySql";
import {
  cellEditorKind,
  editKey,
  type CellEditorKind,
} from "../../utils/edits";
import {
  buildForeignKeyLookupSql,
  formatForeignKeyTarget,
  resolveResultForeignKeys,
} from "../../utils/foreignKeys";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { CellInspector } from "./CellInspector";
import { ForeignKeyPeek, type ForeignKeyPeekTarget } from "./ForeignKeyPeek";
import { InlineCellEditor } from "./InlineCellEditor";

const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 26;
const ROW_NUM_WIDTH = 42;
const NULL_CELL: CellValue = { type: "null" };
const EXPORT_FORMATS = ["csv", "json", "jsonl"] as const;

function pathBasename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

type CellPoint = { row: number; col: number };
type Selection = { anchor: CellPoint; focus: CellPoint };
type SortState = { col: number; dir: "asc" | "desc" } | null;

type InlineEditingState = {
  rowIndex: number;
  colIndex: number;
  cell: CellValue;
  kind: CellEditorKind;
};

type SqlCopyAction = "insert" | "insertMulti" | "update" | "where" | "in";

const SQL_COPY_LABELS: Record<SqlCopyAction, string> = {
  insert: "SQL INSERT",
  insertMulti: "SQL INSERT (multi-row)",
  update: "SQL UPDATE",
  where: "SQL WHERE",
  in: "SQL IN (...)",
};

function CopyMenuItems({
  canCopy,
  canCopyIn,
  onCopy,
  onCopySql,
}: {
  canCopy: boolean;
  canCopyIn: boolean;
  onCopy: (format: CopyFormat) => void;
  onCopySql: (action: SqlCopyAction) => void;
}) {
  const itemClass =
    "flex w-full items-center justify-between gap-3 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)] disabled:cursor-not-allowed disabled:text-faint disabled:hover:bg-transparent";
  const run = (callback: () => void) => (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    callback();
  };
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopy("tsv"))}
      >
        <span>Copy (TSV)</span>
        <span className="font-mono text-[9px] text-faint">⌘C</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopy("csv"))}
      >
        <span>Copy as CSV</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopy("json"))}
      >
        <span>Copy as JSON</span>
      </button>
      <div role="separator" className="my-1 h-px bg-border" />
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopySql("insert"))}
      >
        <span>Copy as SQL INSERT</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopySql("insertMulti"))}
      >
        <span>Copy as SQL INSERT (multi-row)</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopySql("update"))}
      >
        <span>Copy as SQL UPDATE</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopy}
        onClick={run(() => onCopySql("where"))}
      >
        <span>Copy as SQL WHERE</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        disabled={!canCopyIn}
        title={
          canCopyIn
            ? "Copy selected values as a deduplicated IN (...) list"
            : "Select cells from a single column to copy an IN (...) list"
        }
        onClick={run(() => onCopySql("in"))}
      >
        <span>Copy as SQL IN (...)</span>
      </button>
    </>
  );
}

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
  tabId,
  tab,
  editability,
  driver,
}: {
  tabId: string;
  tab: Pick<
    QueryTab,
    | "queryId"
    | "columns"
    | "batches"
    | "edits"
    | "connectionId"
    | "databaseName"
    | "lastExecutedSql"
    | "exportState"
    | "running"
  >;
  editability: EditabilityState;
  driver: DbDriver;
}) {
  const columns = tab.columns;
  const flat = useFlatRows(tab.batches);
  const rows = flat.rows;

  const stageEdit = useQueriesStore((state) => state.stageEdit);
  const revertEdit = useQueriesStore((state) => state.revertEdit);
  const revertRowEdits = useQueriesStore((state) => state.revertRowEdits);
  const discardEdits = useQueriesStore((state) => state.discardEdits);
  const setReviewOpen = useQueriesStore((state) => state.setReviewOpen);
  const dismissExport = useQueriesStore((state) => state.dismissExport);
  const { runExport, cancelExport } = useExport();

  const parentRef = useRef<HTMLDivElement>(null);
  const feedbackTimer = useRef<number | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const copyMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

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
  const [editing, setEditing] = useState<InlineEditingState | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [copyMenuOpen, setCopyMenuOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    displayRow: number | null;
    col: number | null;
  } | null>(null);
  const [peekStack, setPeekStack] = useState<ForeignKeyPeekTarget[]>([]);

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
    setEditing(null);
    setExportMenuOpen(false);
    setCopyMenuOpen(false);
    setContextMenu(null);
    setPeekStack([]);
  }, [tab.queryId]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (
        exportMenuRef.current &&
        !exportMenuRef.current.contains(event.target as Node)
      ) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExportMenuOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [exportMenuOpen]);

  useEffect(() => {
    if (!copyMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (
        copyMenuRef.current &&
        !copyMenuRef.current.contains(event.target as Node)
      ) {
        setCopyMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setCopyMenuOpen(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [copyMenuOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onMouseDown = (event: MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(event.target as Node)
      ) {
        close();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    setColWidths(columns.map(defaultColumnWidth));
    setSelection(null);
    setInspector(null);
    setEditing(null);
    setContextMenu(null);
    setCopyMenuOpen(false);
    setPeekStack([]);
  }, [columnsKey, columns]);

  useEffect(() => {
    if (!editability.editable) setEditing(null);
  }, [editability.editable]);

  useEffect(() => {
    const onExportRequest = () => {
      if (
        !tab.connectionId ||
        !tab.lastExecutedSql ||
        tab.running ||
        tab.exportState?.running
      ) {
        return;
      }
      setExportMenuOpen(true);
    };
    window.addEventListener(EXPORT_REQUEST_EVENT, onExportRequest);
    return () => window.removeEventListener(EXPORT_REQUEST_EVENT, onExportRequest);
  }, [tab.connectionId, tab.lastExecutedSql, tab.running, tab.exportState?.running]);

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
  const canCopy = bounds !== null && rowCount > 0 && selectedCount > 0;
  const canCopyIn = canCopy && bounds !== null && bounds.c1 === bounds.c2;
  const editCount = Object.keys(tab.edits).length;

  const foreignKeyLookup = useTableForeignKeys({
    connectionId: tab.connectionId,
    databaseName: tab.databaseName,
    schema: editability.relation?.schema ?? null,
    table: editability.relation?.name ?? null,
    running: tab.running,
  });

  const columnForeignKeys = useMemo(
    () =>
      resolveResultForeignKeys(
        foreignKeyLookup.foreignKeys,
        editability.sourceColumns,
        columns.length,
        driver,
      ),
    [
      foreignKeyLookup.foreignKeys,
      editability.sourceColumns,
      columns.length,
      driver,
    ],
  );

  const pkColumnIndices = useMemo(() => {
    const indices = new Set<number>();
    if (editability.target) {
      for (const index of editability.target.pkResultIndices) {
        indices.add(index);
      }
    } else if (editability.table?.pkColumns.length) {
      const pkNames = new Set(
        editability.table.pkColumns.map((name) => name.toLowerCase()),
      );
      columns.forEach((column, index) => {
        if (pkNames.has(column.name.toLowerCase())) indices.add(index);
      });
    }
    columns.forEach((column, index) => {
      if (column.primaryKey) indices.add(index);
    });
    return indices;
  }, [columns, editability.table, editability.target]);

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

  const cellFor = (originalRow: number, col: number): CellValue => {
    const edit = tab.edits[editKey(originalRow, col)];
    return edit ? edit.value : getCell(rows[originalRow], col);
  };

  // Native macOS Edit > Copy and Cmd+C are handled by AppKit before keydown
  // reaches the webview. Handle the resulting DOM copy event so grid
  // selections still copy as TSV when the grid itself has focus.
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => {
      const grid = parentRef.current;
      if (!grid || document.activeElement !== grid) return;
      if (!bounds || rowCount === 0) return;
      const selected: CellValue[][] = [];
      for (let r = bounds.r1; r <= bounds.r2; r += 1) {
        const originalRow = sortedIndices[r];
        if (originalRow === undefined) continue;
        const slice: CellValue[] = [];
        for (let c = bounds.c1; c <= bounds.c2; c += 1) {
          slice.push(cellFor(originalRow, c));
        }
        selected.push(slice);
      }
      if (selected.length === 0) return;
      event.clipboardData?.setData("text/plain", serializeRows(selected, "tsv"));
      event.preventDefault();
    };
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  });

  const foreignKeyTargetForCell = (
    displayRow: number,
    col: number,
  ): { foreignKey: ForeignKeyMeta; cell: CellValue } | null => {
    const foreignKey = columnForeignKeys[col] ?? null;
    if (!foreignKey) return null;
    const originalRow = sortedIndices[displayRow];
    const column = columns[col];
    if (originalRow === undefined || !column) return null;
    const cell = cellFor(originalRow, col);
    if (cell.type === "null") return null;
    return { foreignKey, cell };
  };

  const openPeekForTarget = (foreignKey: ForeignKeyMeta, cell: CellValue) => {
    if (!tab.connectionId || cell.type === "null") return;
    setInspector(null);
    setEditing(null);
    setPeekStack([
      {
        driver,
        connectionId: tab.connectionId,
        databaseName: tab.databaseName,
        foreignKey,
        value: cell,
      },
    ]);
  };

  const openReferencedRowInNewTab = (
    target: ForeignKeyPeekTarget,
    sql: string,
  ) => {
    setPeekStack([]);
    const queries = useQueriesStore.getState();
    const newTabId = queries.createTab(target.connectionId, sql, {
      databaseName: target.databaseName,
    });
    void runQueryExecute(newTabId, sql);
  };

  const jumpToReferencedRow = (foreignKey: ForeignKeyMeta, cell: CellValue) => {
    if (!tab.connectionId || cell.type === "null") return;
    try {
      const sql = buildForeignKeyLookupSql(driver, foreignKey, cell);
      if (!sql) return;
      openReferencedRowInNewTab(
        {
          driver,
          connectionId: tab.connectionId,
          databaseName: tab.databaseName,
          foreignKey,
          value: cell,
        },
        sql,
      );
    } catch {
      // Non-finite floats cannot be encoded as SQL literals; leave the cell untouched.
    }
  };

  const openInspector = (displayRow: number, col: number) => {
    const originalRow = sortedIndices[displayRow];
    const column = columns[col];
    if (originalRow === undefined || !column) return;
    setPeekStack([]);
    setInspector({
      cell: cellFor(originalRow, col),
      column,
    });
  };

  const openEditor = (displayRow: number, col: number) => {
    if (!editability.editable || !editability.target) {
      openInspector(displayRow, col);
      return;
    }
    const originalRow = sortedIndices[displayRow];
    const column = columns[col];
    if (originalRow === undefined || !column) return;
    const effective = cellFor(originalRow, col);
    const tableColumn = editability.target.tableColumnsByIndex[col] ?? null;
    const kind = cellEditorKind(effective, tableColumn);
    if (kind === "bytes" || effective.type === "bytes") {
      openInspector(displayRow, col);
      return;
    }
    setSelection({
      anchor: { row: displayRow, col },
      focus: { row: displayRow, col },
    });
    setInspector(null);
    setPeekStack([]);
    setEditing({ rowIndex: originalRow, colIndex: col, cell: effective, kind });
  };

  const showCopyFeedback = (message: string) => {
    setCopyFeedback(message);
    if (feedbackTimer.current !== null) {
      window.clearTimeout(feedbackTimer.current);
    }
    feedbackTimer.current = window.setTimeout(() => setCopyFeedback(null), 2200);
  };

  const copySelection = async (format: CopyFormat) => {
    if (!bounds || rowCount === 0) return;
    const selected: CellValue[][] = [];
    for (let r = bounds.r1; r <= bounds.r2; r += 1) {
      const originalRow = sortedIndices[r];
      if (originalRow === undefined) continue;
      const slice: CellValue[] = [];
      for (let c = bounds.c1; c <= bounds.c2; c += 1) {
        slice.push(cellFor(originalRow, c));
      }
      selected.push(slice);
    }
    const text = serializeRows(selected, format);
    try {
      await copyTextToClipboard(text);
      showCopyFeedback(
        `Copied ${selected.length}×${bounds.c2 - bounds.c1 + 1} as ${format.toUpperCase()}`,
      );
    } catch {
      showCopyFeedback("Copy failed");
    }
  };

  const selectedSqlCoords = (): SqlCoordinate[] => {
    if (!bounds || rowCount === 0) return [];
    const coords: SqlCoordinate[] = [];
    for (let r = bounds.r1; r <= bounds.r2; r += 1) {
      const originalRow = sortedIndices[r];
      if (originalRow === undefined) continue;
      for (let c = bounds.c1; c <= bounds.c2; c += 1) {
        coords.push({ row: originalRow, col: c });
      }
    }
    return coords;
  };

  const copySqlSelection = async (action: SqlCopyAction) => {
    const coords = selectedSqlCoords();
    if (coords.length === 0) return;
    const tableName = editability.table
      ? { schema: editability.table.schema, name: editability.table.name }
      : null;
    const sqlColumns =
      editability.target?.sourceColumns ?? columns.map((column) => column.name);
    const pkColumns =
      editability.table?.pkColumns && editability.table.pkColumns.length > 0
        ? editability.table.pkColumns
        : columns
            .filter((column) => column.primaryKey)
            .map((column) => column.name);

    const effectiveRows = rows.slice();
    const seenRows = new Set<number>();
    for (const coord of coords) {
      if (seenRows.has(coord.row)) continue;
      seenRows.add(coord.row);
      const original = rows[coord.row];
      effectiveRows[coord.row] = columns.map((_column, colIndex) => {
        const edit = tab.edits[editKey(coord.row, colIndex)];
        return edit ? edit.value : getCell(original, colIndex);
      });
    }

    const rowTotal = seenRows.size;
    try {
      let text = "";
      switch (action) {
        case "insert":
          text = toSqlInsert(
            driver,
            tableName,
            sqlColumns,
            effectiveRows,
            coords,
            pkColumns,
          );
          break;
        case "insertMulti":
          text = toSqlInsertMultiRow(
            driver,
            tableName,
            sqlColumns,
            effectiveRows,
            coords,
            pkColumns,
          );
          break;
        case "update":
          text = toSqlUpdate(
            driver,
            tableName,
            sqlColumns,
            effectiveRows,
            coords,
            pkColumns,
          );
          break;
        case "where":
          text = toSqlWhere(
            driver,
            tableName,
            sqlColumns,
            effectiveRows,
            coords,
            pkColumns,
          );
          break;
        case "in":
          text = toSqlInList(
            driver,
            tableName,
            sqlColumns,
            effectiveRows,
            coords,
            pkColumns,
          );
          break;
      }
      if (!text) return;
      await copyTextToClipboard(text);
      showCopyFeedback(
        `Copied ${rowTotal} ${rowTotal === 1 ? "row" : "rows"} as ${SQL_COPY_LABELS[action]}`,
      );
    } catch {
      showCopyFeedback("Copy failed");
    }
  };

  const openContextMenu = (x: number, y: number, cell?: CellPoint) => {
    const menuWidth = 232;
    const menuHeight = cell ? 320 : 250;
    setContextMenu({
      x: Math.max(4, Math.min(x, window.innerWidth - menuWidth - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - menuHeight - 4)),
      displayRow: cell?.row ?? null,
      col: cell?.col ?? null,
    });
  };

  const handleCellContextMenu = (
    event: ReactMouseEvent<HTMLDivElement>,
    displayRow: number,
    col: number,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (editing) setEditing(null);
    parentRef.current?.focus({ preventScroll: true });
    const inside =
      bounds !== null &&
      displayRow >= bounds.r1 &&
      displayRow <= bounds.r2 &&
      col >= bounds.c1 &&
      col <= bounds.c2;
    if (!inside) {
      const point = { row: displayRow, col };
      setSelection({ anchor: point, focus: point });
      setInspector(null);
    }
    openContextMenu(event.clientX, event.clientY, { row: displayRow, col });
  };

  const toggleSort = (col: number) => {
    setSort((previous) => {
      if (!previous || previous.col !== col) return { col, dir: "asc" };
      if (previous.dir === "asc") return { col, dir: "desc" };
      return null;
    });
    setSelection(null);
    setInspector(null);
    setEditing(null);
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
    if (event.metaKey && !event.shiftKey && !event.altKey) {
      const target = foreignKeyTargetForCell(displayRow, col);
      if (target) {
        event.preventDefault();
        if (editing) setEditing(null);
        parentRef.current?.focus({ preventScroll: true });
        openPeekForTarget(target.foreignKey, target.cell);
        return;
      }
    }
    event.preventDefault();
    if (editing) setEditing(null);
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
    if (editing) setEditing(null);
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
      if (selection && bounds) {
        const originalRow = sortedIndices[selection.focus.row];
        const col = selection.focus.col;
        if (
          originalRow !== undefined &&
          tab.edits[editKey(originalRow, col)] !== undefined
        ) {
          event.preventDefault();
          revertEdit(tabId, originalRow, col);
          return;
        }
      }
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
        openEditor(selection.focus.row, selection.focus.col);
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
  const contextForeignKeyTarget =
    contextMenu && contextMenu.displayRow !== null && contextMenu.col !== null
      ? foreignKeyTargetForCell(contextMenu.displayRow, contextMenu.col)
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
          {editCount > 0 ? (
            <>
              <span
                className="whitespace-nowrap px-1 text-[10px] font-medium text-warn"
                title="Staged local edits not yet committed to the database"
              >
                {editCount} unsaved
              </span>
              <button
                type="button"
                className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
                title="Discard all staged edits on this tab"
                onClick={() => {
                  setEditing(null);
                  discardEdits(tabId);
                }}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn h-[19px] border-warn/50 px-1.5 text-[10px] text-warn hover:bg-warn/10"
                title="Preview generated SQL and commit changes (⌘S)"
                onClick={() => {
                  setEditing(null);
                  setReviewOpen(tabId, true);
                }}
              >
                Review &amp; Commit
              </button>
            </>
          ) : null}
          {editability.editable ? (
            <span
              className="hidden whitespace-nowrap px-1 text-[10px] text-faint xl:inline"
              title={editability.reason}
            >
              Editable
            </span>
          ) : (
            <span
              className="flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[10px] text-faint"
              title={
                editability.loading
                  ? editability.reason
                  : `Read-only: ${editability.reason}`
              }
            >
              <Icon name="lock" size={9} />
              Read-only
            </span>
          )}
          <div ref={copyMenuRef} className="relative z-30 flex shrink-0 items-center">
            <button
              type="button"
              className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
              disabled={!canCopy}
              title={
                canCopy
                  ? "Copy selection as TSV, CSV, JSON, or SQL statements"
                  : "Select cells to copy"
              }
              aria-haspopup="menu"
              aria-expanded={copyMenuOpen}
              onClick={() => {
                setContextMenu(null);
                setCopyMenuOpen((open) => !open);
              }}
            >
              <Icon name="copy" size={10} />
              Copy
              <Icon name="chevronDown" size={8} />
            </button>
            {copyMenuOpen ? (
              <div
                role="menu"
                aria-label="Copy format"
                className="absolute right-0 top-full z-50 mt-1 w-[232px] rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
              >
                <CopyMenuItems
                  canCopy={canCopy}
                  canCopyIn={canCopyIn}
                  onCopy={(format) => {
                    setCopyMenuOpen(false);
                    void copySelection(format);
                  }}
                  onCopySql={(action) => {
                    setCopyMenuOpen(false);
                    void copySqlSelection(action);
                  }}
                />
              </div>
            ) : null}
          </div>
          {tab.exportState ? (
            tab.exportState.running ? (
              <span className="flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[10px] text-muted">
                <Spinner />
                <span>
                  {tab.exportState.canceling
                    ? "Canceling export…"
                    : `Exporting ${EXPORT_FORMAT_LABELS[tab.exportState.format]}…`}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
                  disabled={tab.exportState.canceling}
                  title="Cancel export"
                  onClick={() => void cancelExport(tabId)}
                >
                  Cancel
                </button>
              </span>
            ) : tab.exportState.error ? (
              <span
                className="flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[10px] text-danger"
                title={tab.exportState.error.message}
              >
                <Icon name="alert" size={10} />
                <span className="max-w-[190px] truncate">
                  Export failed: {tab.exportState.error.message}
                </span>
                <button
                  type="button"
                  className="flex h-4 w-4 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg"
                  title="Dismiss export status"
                  aria-label="Dismiss export status"
                  onClick={() => dismissExport(tabId)}
                >
                  <Icon name="x" size={9} />
                </button>
              </span>
            ) : tab.exportState.result ? (
              tab.exportState.result.canceled ? (
                <span className="flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[10px] text-warn">
                  <Icon name="alert" size={10} />
                  <span>Export canceled</span>
                  <button
                    type="button"
                    className="flex h-4 w-4 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg"
                    title="Dismiss export status"
                    aria-label="Dismiss export status"
                    onClick={() => dismissExport(tabId)}
                  >
                    <Icon name="x" size={9} />
                  </button>
                </span>
              ) : (
                <span
                  className="flex shrink-0 items-center gap-1 whitespace-nowrap px-1 text-[10px] text-success"
                  title={tab.exportState.result.destinationPath}
                >
                  <Icon name="check" size={10} />
                  <span className="max-w-[210px] truncate">
                    Exported {tab.exportState.result.rowsExported}{" "}
                    {tab.exportState.result.rowsExported === 1 ? "row" : "rows"} ·{" "}
                    {pathBasename(tab.exportState.result.destinationPath)}
                  </span>
                  <button
                    type="button"
                    className="flex h-4 w-4 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg"
                    title="Dismiss export status"
                    aria-label="Dismiss export status"
                    onClick={() => dismissExport(tabId)}
                  >
                    <Icon name="x" size={9} />
                  </button>
                </span>
              )
            ) : null
          ) : null}
          <div ref={exportMenuRef} className="relative z-30 flex shrink-0 items-center">
            <button
              type="button"
              className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
              disabled={
                !tab.connectionId ||
                !tab.lastExecutedSql ||
                tab.running ||
                !!tab.exportState?.running
              }
              title={
                !tab.connectionId || !tab.lastExecutedSql
                  ? "Run a query before exporting"
                  : tab.running
                    ? "Wait for the query to finish before exporting"
                    : "Export query results to CSV, JSON, or JSON Lines"
              }
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen((open) => !open)}
            >
              <Icon name="download" size={10} />
              Export…
            </button>
            {exportMenuOpen ? (
              <div
                role="menu"
                aria-label="Export format"
                className="absolute right-0 top-full z-50 mt-1 w-[170px] rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
              >
                {EXPORT_FORMATS.map((format) => (
                  <button
                    key={format}
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center justify-between rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                    title={`Export all rows as ${EXPORT_FORMAT_LABELS[format]}`}
                    onClick={() => {
                      setExportMenuOpen(false);
                      void runExport(tabId, format);
                    }}
                  >
                    <span>{EXPORT_FORMAT_LABELS[format]}</span>
                    <span className="font-mono text-[9px] text-faint">.{format}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={parentRef}
          tabIndex={0}
          className="absolute inset-0 overflow-auto outline-none"
          onKeyDown={handleGridKeyDown}
          onContextMenu={(event) => {
            if (!canCopy) return;
            event.preventDefault();
            openContextMenu(event.clientX, event.clientY, selection?.focus);
          }}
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
                const isPk = pkColumnIndices.has(colIndex);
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
                      title={`Sort by ${column.name}${isPk ? " (primary key)" : ""}`}
                    >
                      <span className="min-w-0 truncate text-[11px] font-semibold">
                        {column.name}
                      </span>
                      {isPk ? (
                        <span
                          className="shrink-0 rounded-[2px] border border-accent/25 bg-accent/10 px-0.5 font-mono text-[8px] font-semibold leading-[12px] text-accent/90"
                          title="Primary key"
                        >
                          PK
                        </span>
                      ) : null}
                      <span
                        className="max-w-[84px] shrink-0 truncate rounded-[3px] border border-border bg-bg/60 px-1 font-mono text-[9px] leading-[13px] text-muted"
                        title={`${column.typeName}${isPk ? " · primary key" : ""}${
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
                const rowHasEdits = columns.some(
                  (_column, colIndex) =>
                    tab.edits[editKey(originalRow, colIndex)] !== undefined,
                );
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
                      className={`flex shrink-0 cursor-default select-none items-center gap-1 border-r border-border/60 font-mono text-[10px] ${
                        rowHasEdits
                          ? "justify-between pl-1 text-warn"
                          : "justify-end pr-1.5 text-faint"
                      }`}
                      style={{ width: ROW_NUM_WIDTH, height: ROW_HEIGHT }}
                      onPointerDown={(event) => handleRowNumberPointerDown(event, displayRow)}
                      title={
                        rowHasEdits
                          ? `Row ${originalRow + 1} has staged edits`
                          : `Row ${originalRow + 1}`
                      }
                    >
                      <span>{originalRow + 1}</span>
                      {rowHasEdits ? (
                        <button
                          type="button"
                          className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] text-warn/90 hover:bg-warn/20"
                          title={`Revert all changes in row ${originalRow + 1}`}
                          aria-label={`Revert row ${originalRow + 1}`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            setEditing(null);
                            revertRowEdits(tabId, originalRow);
                          }}
                        >
                          <Icon name="refresh" size={8} />
                        </button>
                      ) : null}
                    </div>
                    {columns.map((column, colIndex) => {
                      const edit = tab.edits[editKey(originalRow, colIndex)];
                      const isEdited = edit !== undefined;
                      const cell = edit ? edit.value : getCell(row, colIndex);
                      const width = widthFor(colIndex);
                      const selected =
                        bounds !== null &&
                        displayRow >= bounds.r1 &&
                        displayRow <= bounds.r2 &&
                        colIndex >= bounds.c1 &&
                        colIndex <= bounds.c2;
                      const isEditingCell =
                        editing !== null &&
                        editing.rowIndex === originalRow &&
                        editing.colIndex === colIndex;
                      const isNull = cell.type === "null";
                      const isEmptyText = cell.type === "text" && cell.value === "";
                      const numeric = cell.type === "i64" || cell.type === "f64";
                      const canInspect =
                        cell.type === "text" ||
                        cell.type === "json" ||
                        cell.type === "bytes";
                      const isLarge = canInspect && cell.value.length > 40;
                      const tableColumn =
                        editability.target?.tableColumnsByIndex[colIndex] ?? null;
                      const editorKind = cellEditorKind(cell, tableColumn);
                      const columnForeignKey = columnForeignKeys[colIndex] ?? null;
                      const canPeekReferencedRow =
                        columnForeignKey !== null && !isNull;
                      const fullDisplayText = isNull
                        ? "NULL"
                        : isEmptyText
                          ? '""'
                          : formatCellValue(cell);
                      const displayText =
                        fullDisplayText.length > 400
                          ? `${fullDisplayText.slice(0, 400)}…`
                          : fullDisplayText;
                      const valueTitle = isNull
                        ? "NULL"
                        : isEmptyText
                          ? "Empty string"
                          : fullDisplayText.length <= 200
                            ? fullDisplayText
                            : "Double-click to inspect";
                      const cellTitle = isEditingCell
                        ? undefined
                        : [
                            valueTitle,
                            canPeekReferencedRow && columnForeignKey
                              ? `⌘-click to peek referenced row in ${formatForeignKeyTarget(columnForeignKey)}`
                              : null,
                            editability.editable
                              ? editorKind === "bytes"
                                ? "Binary values are read-only in this version"
                                : "Double-click or press Enter to edit"
                              : `Read-only: ${editability.reason}`,
                          ]
                            .filter((part): part is string => part !== null)
                            .join(" · ");
                      const cellClassName = [
                        "group/cell relative flex h-full shrink-0 cursor-default items-center border-r border-border/50 px-2 font-mono text-[11px]",
                        numeric ? "justify-end" : "",
                        isEditingCell
                          ? "z-20 overflow-visible border-accent bg-panel shadow-[inset_0_0_0_1px_var(--accent)]"
                          : "overflow-hidden",
                        !isEditingCell && isEdited
                          ? "bg-warn/10 shadow-[inset_0_0_0_1px_var(--warn)]"
                          : "",
                        !isEditingCell && selected && !isEdited
                          ? "bg-[var(--selection)] shadow-[inset_0_0_0_1px_var(--selection-border)]"
                          : "",
                        !isEditingCell && selected && isEdited
                          ? "ring-1 ring-inset ring-[var(--selection-border)]"
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" ");
                      return (
                        <div
                          key={`${column.name}-${colIndex}`}
                          role="gridcell"
                          aria-selected={selected}
                          className={cellClassName}
                          style={{ width, height: ROW_HEIGHT }}
                          title={cellTitle}
                          onPointerDown={(event) =>
                            handleCellPointerDown(event, displayRow, colIndex)
                          }
                          onPointerEnter={() =>
                            handleCellPointerEnter(displayRow, colIndex)
                          }
                          onContextMenu={(event) =>
                            handleCellContextMenu(event, displayRow, colIndex)
                          }
                          onDoubleClick={(event) => {
                            event.stopPropagation();
                            if (editability.editable && editorKind !== "bytes") {
                              openEditor(displayRow, colIndex);
                            } else {
                              openInspector(displayRow, colIndex);
                            }
                          }}
                        >
                          {isEditingCell && editing ? (
                            <div
                              className="absolute left-0 top-0 z-30 border border-accent bg-panel px-1 shadow-[var(--shadow)]"
                              style={{
                                width: Math.max(width, 210),
                                height: ROW_HEIGHT,
                              }}
                              onPointerDown={(event) => event.stopPropagation()}
                              onDoubleClick={(event) => event.stopPropagation()}
                            >
                              <InlineCellEditor
                                key={`${editing.rowIndex}:${editing.colIndex}`}
                                kind={editing.kind}
                                initialCell={editing.cell}
                                columnName={column.name}
                                onCommit={(value) => {
                                  const originalCell = getCell(
                                    rows[editing.rowIndex],
                                    editing.colIndex,
                                  );
                                  stageEdit(
                                    tabId,
                                    editing.rowIndex,
                                    editing.colIndex,
                                    originalCell,
                                    value,
                                  );
                                  setEditing(null);
                                }}
                                onCancel={() => setEditing(null)}
                              />
                            </div>
                          ) : (
                            <>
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
                              {isEdited ? (
                                <button
                                  type="button"
                                  className="ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-warn/90 hover:bg-warn/20 hover:text-warn"
                                  title="Revert cell to original value (Escape)"
                                  aria-label={`Revert ${column.name}`}
                                  onPointerDown={(event) => event.stopPropagation()}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    revertEdit(tabId, originalRow, colIndex);
                                  }}
                                >
                                  <Icon name="refresh" size={9} />
                                </button>
                              ) : null}
                              {canPeekReferencedRow && columnForeignKey ? (
                                <button
                                  type="button"
                                  className={`ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-accent/80 hover:bg-[var(--active)] hover:text-accent ${
                                    selected
                                      ? "opacity-100"
                                      : "opacity-0 group-hover/cell:opacity-100"
                                  }`}
                                  title={`Peek referenced row in ${formatForeignKeyTarget(columnForeignKey)}`}
                                  aria-label={`Peek referenced row for ${column.name}`}
                                  onPointerDown={(event) => event.stopPropagation()}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    openPeekForTarget(columnForeignKey, cell);
                                  }}
                                >
                                  <Icon name="arrowUpRight" size={9} />
                                </button>
                              ) : null}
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
                            </>
                          )}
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

        {peekStack.length > 0 ? (
          <ForeignKeyPeek
            stack={peekStack}
            onPeek={(target) => setPeekStack((previous) => [...previous, target])}
            onBack={() => setPeekStack((previous) => previous.slice(0, -1))}
            onClose={() => setPeekStack([])}
            onOpenInNewTab={(target, sql) =>
              openReferencedRowInNewTab(target, sql)
            }
          />
        ) : null}
      </div>

      {contextMenu ? (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="Result actions"
          className="fixed z-[70] w-[232px] rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {contextForeignKeyTarget ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                onClick={() => {
                  setContextMenu(null);
                  openPeekForTarget(
                    contextForeignKeyTarget.foreignKey,
                    contextForeignKeyTarget.cell,
                  );
                }}
              >
                <Icon name="arrowUpRight" size={10} className="text-accent" />
                <span>Peek Referenced Row</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                onClick={() => {
                  setContextMenu(null);
                  jumpToReferencedRow(
                    contextForeignKeyTarget.foreignKey,
                    contextForeignKeyTarget.cell,
                  );
                }}
              >
                <Icon name="arrowUpRight" size={10} className="text-muted" />
                <span>Go to Referenced Row in New Tab</span>
              </button>
              <div role="separator" className="my-1 h-px bg-border" />
            </>
          ) : null}
          <CopyMenuItems
            canCopy={canCopy}
            canCopyIn={canCopyIn}
            onCopy={(format) => {
              setContextMenu(null);
              void copySelection(format);
            }}
            onCopySql={(action) => {
              setContextMenu(null);
              void copySqlSelection(action);
            }}
          />
        </div>
      ) : null}

      {copyFeedback ? (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-3 right-3 z-[80] flex items-center gap-1.5 rounded-[7px] border border-border-strong bg-panel px-2.5 py-1.5 text-[11px] text-fg shadow-[var(--shadow)]"
        >
          <Icon name="check" size={11} className="text-success" />
          <span>{copyFeedback}</span>
        </div>
      ) : null}
    </div>
  );
}

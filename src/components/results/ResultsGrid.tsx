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
import { useQueriesStore, watchBlockedReason } from "../../stores/queries";
import {
  WATCH_INTERVALS,
  type QueryTab,
  type VirtualColumn,
  type WatchIntervalMs,
} from "../../types/ui";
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
  createColumnProfileCache,
  filterRowIndices,
  filterValuesEqual,
  getCachedColumnProfile,
  profileCellArray,
  profileColumn,
  type ColumnProfile,
  type ColumnProfileCache,
} from "../../utils/columnProfile";
import {
  cellEditorKind,
  countStagedChanges,
  editKey,
  hasStagedChanges,
  type CellEditorKind,
} from "../../utils/edits";
import {
  extractJsonPathCell,
  formatJsonPathLabel,
  formatJsonSqlPath,
  type JsonPathSegment,
} from "../../utils/jsonPath";
import { QUICK_FILTER_FOCUS_EVENT } from "../../utils/quickFilter";
import {
  buildForeignKeyLookupSql,
  formatForeignKeyTarget,
  resolveResultForeignKeys,
} from "../../utils/foreignKeys";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { CellInspector } from "./CellInspector";
import {
  ColumnProfileBar,
  ColumnProfilePopover,
} from "./ColumnProfilePopover";
import { ForeignKeyPeek, type ForeignKeyPeekTarget } from "./ForeignKeyPeek";
import { InlineCellEditor } from "./InlineCellEditor";
import { LocalFilterStrip } from "./LocalFilterStrip";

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

function watchIntervalLabel(intervalMs: number): string {
  return `${intervalMs / 1000}s`;
}

type CellPoint = { row: number; col: number };
type Selection = { anchor: CellPoint; focus: CellPoint };
type SortState = { col: number; dir: "asc" | "desc" } | null;

type RowRef =
  | { kind: "base"; originalRow: number }
  | { kind: "draft"; draftId: string; draftIndex: number };

type InlineEditingTarget =
  | { kind: "base"; originalRow: number }
  | { kind: "draft"; draftId: string };

type InlineEditingState = {
  target: InlineEditingTarget;
  colIndex: number;
  cell: CellValue;
  isDefault: boolean;
  kind: CellEditorKind;
};

type SqlCopyAction = "insert" | "insertMulti" | "update" | "where" | "in";

type GridColumn =
  | { kind: "base"; index: number; column: ColumnMeta }
  | {
      kind: "virtual";
      index: number;
      column: ColumnMeta;
      virtualColumn: VirtualColumn;
    };

type InspectorState = {
  cell: CellValue;
  column: ColumnMeta;
  sourceColumnIndex: number;
  sourceColumnName: string;
  basePath: JsonPathSegment[];
};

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
        <span className="text-[9px] tabular-nums text-faint">⌘C</span>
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
  localSqlEnabled,
  localSqlOpen,
  localResultActive,
  onToggleLocalSql,
}: {
  tabId: string;
  tab: Pick<
    QueryTab,
    | "queryId"
    | "columns"
    | "virtualColumns"
    | "batches"
    | "edits"
    | "stagedInserts"
    | "stagedDeletes"
    | "connectionId"
    | "databaseName"
    | "lastExecutedSql"
    | "lastQueryParams"
    | "watch"
    | "watchHighlights"
    | "exportState"
    | "running"
    | "profileBars"
    | "localFilters"
  >;
  editability: EditabilityState;
  driver: DbDriver;
  localSqlEnabled: boolean;
  localSqlOpen: boolean;
  localResultActive: boolean;
  onToggleLocalSql: () => void;
}) {
  const columns = tab.columns;
  const virtualColumns = tab.virtualColumns;
  const flat = useFlatRows(tab.batches);
  const rows = flat.rows;
  const stagedInserts = tab.stagedInserts;
  const stagedDeletes = tab.stagedDeletes;
  const localFilters = tab.localFilters;
  const profileBars = tab.profileBars;
  const watch = tab.watch;
  const watchHighlights = tab.watchHighlights;
  const highlightVariant = watchHighlights
    ? watchHighlights.generation % 2 === 0
      ? "a"
      : "b"
    : null;

  const stageEdit = useQueriesStore((state) => state.stageEdit);
  const revertEdit = useQueriesStore((state) => state.revertEdit);
  const revertRowEdits = useQueriesStore((state) => state.revertRowEdits);
  const addStagedRow = useQueriesStore((state) => state.addStagedRow);
  const duplicateStagedRow = useQueriesStore((state) => state.duplicateStagedRow);
  const setStagedRowCell = useQueriesStore((state) => state.setStagedRowCell);
  const removeStagedRow = useQueriesStore((state) => state.removeStagedRow);
  const stageDeleteRow = useQueriesStore((state) => state.stageDeleteRow);
  const undoDeleteRow = useQueriesStore((state) => state.undoDeleteRow);
  const discardEdits = useQueriesStore((state) => state.discardEdits);
  const setReviewOpen = useQueriesStore((state) => state.setReviewOpen);
  const addVirtualColumn = useQueriesStore((state) => state.addVirtualColumn);
  const removeVirtualColumn = useQueriesStore((state) => state.removeVirtualColumn);
  const dismissExport = useQueriesStore((state) => state.dismissExport);
  const setProfileBars = useQueriesStore((state) => state.setProfileBars);
  const setWatchEnabled = useQueriesStore((state) => state.setWatchEnabled);
  const setWatchInterval = useQueriesStore((state) => state.setWatchInterval);
  const setLocalFilter = useQueriesStore((state) => state.setLocalFilter);
  const removeLocalFilter = useQueriesStore((state) => state.removeLocalFilter);
  const clearLocalFilters = useQueriesStore((state) => state.clearLocalFilters);
  const { runExport, cancelExport } = useExport();

  const parentRef = useRef<HTMLDivElement>(null);
  const feedbackTimer = useRef<number | null>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const copyMenuRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const profilePopoverRef = useRef<HTMLDivElement>(null);
  const profileCacheRef = useRef<ColumnProfileCache>(createColumnProfileCache());

  const [sort, setSort] = useState<SortState>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [dragging, setDragging] = useState(false);
  const [colWidths, setColWidths] = useState<number[]>(() =>
    columns.map(defaultColumnWidth),
  );
  const [inspector, setInspector] = useState<InspectorState | null>(null);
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
  const [selectedRowHeader, setSelectedRowHeader] = useState<number | null>(null);
  const [profilePopover, setProfilePopover] = useState<{
    colIndex: number;
    left: number;
    top: number;
  } | null>(null);
  const [visibleColRange, setVisibleColRange] = useState<{
    start: number;
    end: number;
  }>({ start: 0, end: -1 });

  const columnsKey = useMemo(
    () => columns.map((column) => `${column.name}:${column.typeName}`).join("\u0001"),
    [columns],
  );
  const virtualColumnsKey = useMemo(
    () =>
      virtualColumns
        .map(
          (virtualColumn) =>
            `${virtualColumn.id}:${virtualColumn.sourceColumnIndex}:${JSON.stringify(virtualColumn.path)}`,
        )
        .join("\u0001"),
    [virtualColumns],
  );

  const gridColumns = useMemo<GridColumn[]>(() => {
    const base: GridColumn[] = columns.map((column, index) => ({
      kind: "base",
      index,
      column,
    }));
    const virtual: GridColumn[] = virtualColumns.map((virtualColumn, offset) => ({
      kind: "virtual",
      index: columns.length + offset,
      column: {
        name: virtualColumn.name,
        typeName: "json",
        typeOid: null,
        nullable: true,
        primaryKey: false,
      },
      virtualColumn,
    }));
    return [...base, ...virtual];
  }, [columns, virtualColumns]);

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
    setSelectedRowHeader(null);
    setProfilePopover(null);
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
    if (!profilePopover) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("[data-column-profile-trigger]")
      ) {
        return;
      }
      if (
        profilePopoverRef.current &&
        !profilePopoverRef.current.contains(target as Node)
      ) {
        setProfilePopover(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setProfilePopover(null);
    };
    const close = () => setProfilePopover(null);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Node &&
        profilePopoverRef.current?.contains(target)
      ) {
        return;
      }
      setProfilePopover(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [profilePopover]);

  useEffect(() => {
    setColWidths(gridColumns.map((gridColumn) => defaultColumnWidth(gridColumn.column)));
    setSelection(null);
    setInspector(null);
    setEditing(null);
    setContextMenu(null);
    setCopyMenuOpen(false);
    setPeekStack([]);
    setSelectedRowHeader(null);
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
        tab.exportState?.running ||
        localResultActive
      ) {
        return;
      }
      setExportMenuOpen(true);
    };
    window.addEventListener(EXPORT_REQUEST_EVENT, onExportRequest);
    return () => window.removeEventListener(EXPORT_REQUEST_EVENT, onExportRequest);
  }, [
    tab.connectionId,
    tab.lastExecutedSql,
    tab.running,
    tab.exportState?.running,
    localResultActive,
  ]);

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

  const virtualCells = useMemo(() => {
    return virtualColumns.map((virtualColumn) =>
      rows.map((row, rowIndex) => {
        const edit = tab.edits[editKey(rowIndex, virtualColumn.sourceColumnIndex)];
        const sourceCell = edit
          ? edit.value
          : getCell(row, virtualColumn.sourceColumnIndex);
        return extractJsonPathCell(sourceCell, virtualColumn.path);
      }),
    );
  }, [rows, flat.version, tab.edits, virtualColumns]);

  const filteredIndices = useMemo(
    () =>
      localFilters.length > 0 ? filterRowIndices(rows, localFilters) : null,
    [rows, flat.version, localFilters],
  );

  const sortedIndices = useMemo(() => {
    const indices = filteredIndices
      ? filteredIndices.slice()
      : Array.from({ length: rows.length }, (_value, index) => index);
    if (!sort) return indices;
    const { col, dir } = sort;
    const cellForSort = (originalRow: number): CellValue => {
      if (col < columns.length) return getCell(rows[originalRow], col);
      const virtualIndex = col - columns.length;
      return virtualCells[virtualIndex]?.[originalRow] ?? NULL_CELL;
    };
    indices.sort((ia, ib) => {
      const cmp = compareCells(cellForSort(ia), cellForSort(ib), dir);
      return cmp !== 0 ? cmp : ia - ib;
    });
    return indices;
  }, [rows, flat.version, filteredIndices, sort, columns.length, virtualCells]);

  const rowRefs = useMemo<RowRef[]>(() => {
    const refs: RowRef[] = sortedIndices.map((originalRow) => ({
      kind: "base" as const,
      originalRow,
    }));
    stagedInserts.forEach((draft, draftIndex) => {
      refs.push({ kind: "draft", draftId: draft.id, draftIndex });
    });
    return refs;
  }, [sortedIndices, stagedInserts]);

  const rowCount = rowRefs.length;
  const bounds = selection ? normalizeSelection(selection) : null;
  const selectedCount = bounds
    ? (bounds.r2 - bounds.r1 + 1) * (bounds.c2 - bounds.c1 + 1)
    : 0;
  const canCopy = bounds !== null && rowCount > 0 && selectedCount > 0;
  const canCopyIn =
    canCopy && bounds !== null && bounds.c1 === bounds.c2 && bounds.c1 < columns.length;
  const stagedCounts = countStagedChanges({
    edits: tab.edits,
    stagedInserts,
    stagedDeletes,
  });
  const stagedTotal =
    stagedCounts.insertCount + stagedCounts.updateCount + stagedCounts.deleteCount;
  const hasChanges = hasStagedChanges({
    edits: tab.edits,
    stagedInserts,
    stagedDeletes,
  });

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
    const column = gridColumns[index]?.column;
    return column ? defaultColumnWidth(column) : 140;
  };

  const totalWidth =
    ROW_NUM_WIDTH +
    gridColumns.reduce((sum, _column, index) => sum + widthFor(index), 0);

  useEffect(() => {
    if (!profileBars || gridColumns.length === 0) {
      setVisibleColRange((previous) =>
        previous.start === 0 && previous.end === -1
          ? previous
          : { start: 0, end: -1 },
      );
      return;
    }
    const element = parentRef.current;
    if (!element) return;
    const update = () => {
      const scrollLeft = element.scrollLeft;
      const left = scrollLeft + ROW_NUM_WIDTH;
      const right = scrollLeft + element.clientWidth;
      let x = ROW_NUM_WIDTH;
      let start = -1;
      let end = -1;
      for (let index = 0; index < gridColumns.length; index += 1) {
        const width = colWidths[index] ?? defaultColumnWidth(gridColumns[index].column);
        if (x + width > left && x < right) {
          if (start === -1) start = index;
          end = index;
        }
        x += width;
      }
      setVisibleColRange((previous) =>
        previous.start === start && previous.end === end
          ? previous
          : { start, end },
      );
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(element);
    }
    return () => {
      element.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [profileBars, gridColumns, colWidths]);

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

  const cellForRef = (ref: RowRef, col: number): CellValue | null => {
    if (ref.kind === "draft") {
      return stagedInserts[ref.draftIndex]?.values[col] ?? null;
    }
    return cellFor(ref.originalRow, col);
  };

  const virtualCellForRef = (ref: RowRef, virtualIndex: number): CellValue => {
    const virtualColumn = virtualColumns[virtualIndex];
    if (!virtualColumn) return NULL_CELL;
    if (ref.kind === "draft") {
      const raw =
        stagedInserts[ref.draftIndex]?.values[virtualColumn.sourceColumnIndex] ??
        null;
      if (raw === null) return NULL_CELL;
      return extractJsonPathCell(raw, virtualColumn.path);
    }
    return virtualCells[virtualIndex]?.[ref.originalRow] ?? NULL_CELL;
  };

  const cellForDisplay = (displayRow: number, col: number): CellValue => {
    const ref = rowRefs[displayRow];
    if (!ref) return NULL_CELL;
    if (col >= columns.length) {
      return virtualCellForRef(ref, col - columns.length);
    }
    return cellForRef(ref, col) ?? NULL_CELL;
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
        if (!rowRefs[r]) continue;
        const slice: CellValue[] = [];
        for (let c = bounds.c1; c <= bounds.c2; c += 1) {
          slice.push(cellForDisplay(r, c));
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
    const ref = rowRefs[displayRow];
    const column = columns[col];
    if (!ref || ref.kind !== "base" || !column) return null;
    const cell = cellFor(ref.originalRow, col);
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
    const ref = rowRefs[displayRow];
    const gridColumn = gridColumns[col];
    if (!ref || !gridColumn) return;
    if (gridColumn.kind === "virtual") {
      const virtualColumn = gridColumn.virtualColumn;
      setPeekStack([]);
      setInspector({
        cell: virtualCellForRef(ref, gridColumn.index - columns.length),
        column: gridColumn.column,
        sourceColumnIndex: virtualColumn.sourceColumnIndex,
        sourceColumnName: virtualColumn.sourceColumnName,
        basePath: virtualColumn.path,
      });
      return;
    }
    if (ref.kind === "draft") {
      const value = cellForRef(ref, col);
      if (value === null) return;
      setPeekStack([]);
      setInspector({
        cell: value,
        column: gridColumn.column,
        sourceColumnIndex: col,
        sourceColumnName: gridColumn.column.name,
        basePath: [],
      });
      return;
    }
    setPeekStack([]);
    setInspector({
      cell: cellFor(ref.originalRow, col),
      column: gridColumn.column,
      sourceColumnIndex: col,
      sourceColumnName: gridColumn.column.name,
      basePath: [],
    });
  };

  const openEditor = (displayRow: number, col: number) => {
    if (col >= columns.length) {
      openInspector(displayRow, col);
      return;
    }
    if (!editability.editable || !editability.target) {
      openInspector(displayRow, col);
      return;
    }
    const ref = rowRefs[displayRow];
    const column = columns[col];
    if (!ref || !column) return;
    const tableColumn = editability.target.tableColumnsByIndex[col] ?? null;
    if (ref.kind === "base") {
      if (stagedDeletes.includes(ref.originalRow)) return;
      const effective = cellFor(ref.originalRow, col);
      const kind = cellEditorKind(effective, tableColumn);
      if (kind === "bytes" || effective.type === "bytes") {
        openInspector(displayRow, col);
        return;
      }
      setSelection({
        anchor: { row: displayRow, col },
        focus: { row: displayRow, col },
      });
      setSelectedRowHeader(null);
      setInspector(null);
      setPeekStack([]);
      setEditing({
        target: { kind: "base", originalRow: ref.originalRow },
        colIndex: col,
        cell: effective,
        isDefault: false,
        kind,
      });
      return;
    }
    const draft = stagedInserts[ref.draftIndex];
    if (!draft) return;
    const raw = draft.values[col] ?? null;
    const isDefault = raw === null;
    const initialCell = raw ?? NULL_CELL;
    const kind = cellEditorKind(isDefault ? undefined : raw, tableColumn);
    if (kind === "bytes" || (raw !== null && raw.type === "bytes")) {
      if (!isDefault) openInspector(displayRow, col);
      return;
    }
    setSelection({
      anchor: { row: displayRow, col },
      focus: { row: displayRow, col },
    });
    setSelectedRowHeader(null);
    setInspector(null);
    setPeekStack([]);
    setEditing({
      target: { kind: "draft", draftId: draft.id },
      colIndex: col,
      cell: initialCell,
      isDefault,
      kind,
    });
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
      if (!rowRefs[r]) continue;
      const slice: CellValue[] = [];
      for (let c = bounds.c1; c <= bounds.c2; c += 1) {
        slice.push(cellForDisplay(r, c));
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
      const ref = rowRefs[r];
      if (!ref || ref.kind !== "base") continue;
      for (let c = bounds.c1; c <= Math.min(bounds.c2, columns.length - 1); c += 1) {
        coords.push({ row: ref.originalRow, col: c });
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

  const selectNewDraftRow = () => {
    if (columns.length === 0) return;
    setSelection({
      anchor: { row: rowCount, col: 0 },
      focus: { row: rowCount, col: 0 },
    });
    setSelectedRowHeader(null);
    rowVirtualizer.scrollToIndex(rowCount, { align: "auto" });
  };

  const handleAddStagedRow = () => {
    if (!editability.editable || !editability.target) return;
    setEditing(null);
    setContextMenu(null);
    const draftId = addStagedRow(tabId);
    if (draftId) selectNewDraftRow();
  };

  const handleDuplicateRow = (displayRow: number) => {
    if (!editability.editable || !editability.target) return;
    const ref = rowRefs[displayRow];
    if (!ref || ref.kind !== "base") return;
    setEditing(null);
    setContextMenu(null);
    const draftId = duplicateStagedRow(
      tabId,
      ref.originalRow,
      editability.target.pkResultIndices,
    );
    if (draftId) selectNewDraftRow();
  };

  const handleDeleteRow = (displayRow: number) => {
    if (!editability.editable || !editability.target) return;
    const ref = rowRefs[displayRow];
    if (!ref) return;
    setEditing(null);
    setContextMenu(null);
    if (ref.kind === "draft") {
      removeStagedRow(tabId, ref.draftId);
      setSelection(null);
      setSelectedRowHeader(null);
    } else {
      stageDeleteRow(tabId, ref.originalRow);
    }
  };

  const handleUndoDeleteRow = (displayRow: number) => {
    const ref = rowRefs[displayRow];
    if (!ref || ref.kind !== "base") return;
    setContextMenu(null);
    undoDeleteRow(tabId, ref.originalRow);
  };

  const handleRemoveDraftRow = (draftId: string) => {
    setEditing(null);
    setContextMenu(null);
    removeStagedRow(tabId, draftId);
    setSelection(null);
    setSelectedRowHeader(null);
  };

  const handleRemoveVirtualColumn = (
    virtualColumnId: string,
    colIndex: number,
  ) => {
    setSort(null);
    setSelection(null);
    setSelectedRowHeader(null);
    setInspector(null);
    setEditing(null);
    setCopyMenuOpen(false);
    setContextMenu(null);
    setColWidths((previous) => {
      if (previous.length <= colIndex) return previous;
      const next = previous.slice();
      next.splice(colIndex, 1);
      return next;
    });
    removeVirtualColumn(tabId, virtualColumnId);
  };

  const handlePromotePath = (path: JsonPathSegment[]) => {
    if (!inspector) return;
    addVirtualColumn(tabId, {
      sourceColumnIndex: inspector.sourceColumnIndex,
      sourceColumnName: inspector.sourceColumnName,
      path,
    });
  };

  const openContextMenu = (x: number, y: number, cell?: CellPoint) => {
    const menuWidth = 232;
    const menuHeight = cell ? 460 : 390;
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
    setSelectedRowHeader(null);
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
        const copy = gridColumns.map((gridColumn, index) =>
          previous[index] ?? defaultColumnWidth(gridColumn.column),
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
    const column = gridColumns[colIndex]?.column;
    if (!column) return;
    setColWidths((previous) => {
      const copy = gridColumns.map((item, index) =>
        previous[index] ?? defaultColumnWidth(item.column),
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
    setSelectedRowHeader(null);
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
    setSelectedRowHeader(displayRow);
    parentRef.current?.focus({ preventScroll: true });
    if (event.shiftKey && selection) {
      const anchorRow = selection.anchor.row;
      setSelection({
        anchor: { row: anchorRow, col: 0 },
        focus: { row: displayRow, col: Math.max(0, gridColumns.length - 1) },
      });
    } else {
      setSelection({
        anchor: { row: displayRow, col: 0 },
        focus: { row: displayRow, col: Math.max(0, gridColumns.length - 1) },
      });
    }
    setDragging(false);
  };

  const handleGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const mod = event.metaKey || event.ctrlKey;
    if (
      event.key === "/" &&
      !mod &&
      !event.altKey &&
      !event.shiftKey &&
      editing === null
    ) {
      event.preventDefault();
      window.dispatchEvent(new Event(QUICK_FILTER_FOCUS_EVENT));
      return;
    }
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c") {
      if (bounds) {
        event.preventDefault();
        void copySelection("tsv");
      }
      return;
    }
    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      selectedRowHeader !== null &&
      !editing
    ) {
      event.preventDefault();
      if (!editability.editable || !editability.target) return;
      const ref = rowRefs[selectedRowHeader];
      if (!ref) return;
      if (ref.kind === "draft") {
        handleRemoveDraftRow(ref.draftId);
      } else if (!stagedDeletes.includes(ref.originalRow)) {
        stageDeleteRow(tabId, ref.originalRow);
      }
      return;
    }
    if (event.key === "Escape") {
      if (selection && bounds) {
        const ref = rowRefs[selection.focus.row];
        const col = selection.focus.col;
        if (col < columns.length) {
          if (ref?.kind === "base") {
            const edit = tab.edits[editKey(ref.originalRow, col)];
            if (edit !== undefined) {
              event.preventDefault();
              revertEdit(tabId, ref.originalRow, col);
              return;
            }
          }
          if (ref?.kind === "draft") {
            const draft = stagedInserts[ref.draftIndex];
            if (draft && draft.values[col] != null) {
              event.preventDefault();
              setStagedRowCell(tabId, ref.draftId, col, null);
              return;
            }
          }
        }
      }
      setSelection(null);
      setSelectedRowHeader(null);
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
        focusCol = Math.min(gridColumns.length - 1, focusCol + 1);
        break;
      case "Home":
        focusCol = 0;
        break;
      case "End":
        focusCol = gridColumns.length - 1;
        break;
      case "Enter":
        event.preventDefault();
        openEditor(selection.focus.row, selection.focus.col);
        return;
      default:
        return;
    }
    event.preventDefault();
    setSelectedRowHeader(null);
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

  const resultVersion = `${tab.queryId ?? "none"}:${flat.version}:${columnsKey}:${virtualColumnsKey}`;
  const profileAt = (colIndex: number): ColumnProfile | null => {
    const gridColumn = gridColumns[colIndex];
    if (!gridColumn) return null;
    return getCachedColumnProfile(
      profileCacheRef.current,
      resultVersion,
      colIndex,
      () =>
        gridColumn.kind === "base"
          ? profileColumn(gridColumn.column, rows, gridColumn.index)
          : profileCellArray(
              gridColumn.column,
              virtualCells[gridColumn.index - columns.length] ?? [],
            ),
    );
  };
  const inlineProfiles = new Map<number, ColumnProfile>();
  if (
    profileBars &&
    visibleColRange.start >= 0 &&
    visibleColRange.end >= visibleColRange.start
  ) {
    const end = Math.min(visibleColRange.end, gridColumns.length - 1);
    for (let colIndex = Math.max(0, visibleColRange.start); colIndex <= end; colIndex += 1) {
      const profile = profileAt(colIndex);
      if (profile) inlineProfiles.set(colIndex, profile);
    }
  }
  const openProfileColumn = profilePopover
    ? gridColumns[profilePopover.colIndex] ?? null
    : null;
  const openProfile = profilePopover ? profileAt(profilePopover.colIndex) : null;
  const toggleProfilePopover = (colIndex: number, trigger: HTMLElement) => {
    if (profilePopover?.colIndex === colIndex) {
      setProfilePopover(null);
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const width = 296;
    setProfilePopover({
      colIndex,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 380)),
    });
  };
  const filteredBaseCount = filteredIndices
    ? filteredIndices.length
    : rows.length;
  const virtualItems = rowVirtualizer.getVirtualItems();
  const activeSortLabel =
    sort && gridColumns[sort.col]
      ? `${gridColumns[sort.col].column.name} ${sort.dir === "asc" ? "↑" : "↓"}`
      : null;
  const contextForeignKeyTarget =
    contextMenu && contextMenu.displayRow !== null && contextMenu.col !== null
      ? foreignKeyTargetForCell(contextMenu.displayRow, contextMenu.col)
      : null;
  const contextRowRef =
    contextMenu && contextMenu.displayRow !== null
      ? rowRefs[contextMenu.displayRow] ?? null
      : null;
  const contextBaseDeleted =
    contextRowRef?.kind === "base" &&
    stagedDeletes.includes(contextRowRef.originalRow);
  const contextDraft =
    contextRowRef?.kind === "draft"
      ? stagedInserts[contextRowRef.draftIndex] ?? null
      : null;
  const contextDraftCellExplicit =
    contextDraft !== null &&
    contextMenu?.col !== null &&
    contextMenu?.col !== undefined &&
    contextMenu.col < columns.length &&
    contextDraft.values[contextMenu.col] != null;
  const watchActive = watch.enabled && !watch.pausedReason;
  const watchPaused = watch.enabled && !!watch.pausedReason;
  const watchGuard = watchBlockedReason(tab);
  const watchDisabled =
    !watch.enabled && (watchGuard !== null || localResultActive);
  const watchDisabledReason =
    localResultActive && !watch.enabled
      ? "Close Local SQL before enabling Watch for the remote query."
      : watchGuard;
  const watchTitle = watch.enabled
    ? watch.pausedReason
      ? `Watch paused: ${watch.pausedReason}. Turn Watch off and on again to resume.`
      : `Watching every ${watchIntervalLabel(watch.intervalMs)} — click to stop.`
    : (watchDisabledReason ??
      `Re-run this read-only query every ${watchIntervalLabel(watch.intervalMs)} and highlight changes.`);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border bg-panel px-2 text-[10.5px] text-muted">
        {activeSortLabel ? (
          <span className="truncate whitespace-nowrap">
            Sorted by <span className="text-fg/85">{activeSortLabel}</span>
          </span>
        ) : null}
        {bounds ? (
          <span className="whitespace-nowrap tabular-nums">
            {activeSortLabel ? "· " : ""}
            {selectedCount} {selectedCount === 1 ? "cell" : "cells"} selected
          </span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {editability.editable && editability.target ? (
            <button
              type="button"
              className="btn btn-ghost h-[19px] px-1.5 text-[10px] text-success hover:bg-success/10"
              disabled={tab.running}
              title="Add a staged draft row (INSERT; DEFAULT columns are omitted)"
              onClick={handleAddStagedRow}
            >
              <Icon name="plus" size={9} />
              Row
            </button>
          ) : null}
          {hasChanges ? (
            <>
              <span
                className="whitespace-nowrap px-1 text-[10px] font-medium text-warn"
                title={`Staged changes not yet committed: +${stagedCounts.insertCount} insert, ~${stagedCounts.updateCount} update, -${stagedCounts.deleteCount} delete`}
              >
                {stagedTotal} unsaved
              </span>
              <button
                type="button"
                className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
                title="Discard all staged inserts, edits, and deletes on this tab"
                onClick={() => {
                  setEditing(null);
                  setSelectedRowHeader(null);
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
              className="whitespace-nowrap px-1 text-[10px] text-faint"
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
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className={`btn h-[19px] px-1.5 text-[10px] ${
                watchActive
                  ? "border-success/40 bg-success/10 text-success hover:bg-success/15"
                  : watchPaused
                    ? "border-warn/40 bg-warn/10 text-warn hover:bg-warn/15"
                    : "btn-ghost"
              }`}
              disabled={watchDisabled}
              aria-pressed={watch.enabled}
              title={watchTitle}
              onClick={() => setWatchEnabled(tabId, !watch.enabled)}
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  watchActive
                    ? "bg-success watch-pulse"
                    : watchPaused
                      ? "bg-warn"
                      : "bg-faint"
                }`}
              />
              {watchActive
                ? `Watching · ${watchIntervalLabel(watch.intervalMs)}`
                : watchPaused
                  ? "Paused"
                  : "Watch"}
            </button>
            <select
              aria-label="Watch interval"
              title="Watch refresh interval"
              className="h-[19px] rounded-[4px] border border-border bg-input px-1 text-[10px] text-muted"
              value={watch.intervalMs}
              onChange={(event) =>
                setWatchInterval(
                  tabId,
                  Number(event.target.value) as WatchIntervalMs,
                )
              }
            >
              {WATCH_INTERVALS.map((interval) => (
                <option key={interval} value={interval}>
                  {watchIntervalLabel(interval)}
                </option>
              ))}
            </select>
            {watchPaused && watch.pausedReason ? (
              <span
                className="max-w-[150px] truncate whitespace-nowrap px-1 text-[10px] text-warn"
                title={watch.pausedReason}
              >
                {watch.pausedReason}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className={`btn h-[19px] px-1.5 text-[10px] ${
              profileBars
                ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/15"
                : "btn-ghost"
            }`}
            aria-pressed={profileBars}
            title={
              profileBars
                ? "Hide inline column profile bars"
                : "Show inline column profile bars for visible columns (computed lazily)"
            }
            onClick={() => setProfileBars(tabId, !profileBars)}
          >
            <Icon name="stats" size={10} />
            Profile
          </button>
          <button
            type="button"
            className={`btn h-[19px] px-1.5 text-[10px] ${
              localSqlOpen
                ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/15"
                : "btn-ghost"
            }`}
            disabled={!localSqlEnabled}
            aria-pressed={localSqlOpen}
            title={
              !localSqlEnabled
                ? "Run a query that returns rows to query the loaded results locally"
                : localSqlOpen
                  ? "Close Local SQL and drop the in-memory result snapshot"
                  : "Filter loaded results with local SQL (in-memory SQLite, no remote query)"
            }
            onClick={onToggleLocalSql}
          >
            <Icon name="code" size={10} />
            Local SQL
          </button>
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
                !!tab.exportState?.running ||
                localResultActive
              }
              title={
                localResultActive
                  ? "Reset or close Local SQL to export the remote result set"
                  : !tab.connectionId || !tab.lastExecutedSql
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
                    <span className="text-[9px] tabular-nums text-faint">.{format}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <LocalFilterStrip
        filters={localFilters}
        totalRows={rows.length}
        filteredRows={filteredBaseCount}
        onRemove={(columnIndex) => removeLocalFilter(tabId, columnIndex)}
        onClear={() => clearLocalFilters(tabId)}
      />

      <div className="relative min-h-0 flex-1">
        <div
          ref={parentRef}
          tabIndex={0}
          className="absolute inset-0 overflow-auto outline-none"
          onKeyDown={handleGridKeyDown}
          onContextMenu={(event) => {
            if (
              !canCopy &&
              !(editability.editable && editability.target)
            ) {
              return;
            }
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
                className="sticky left-0 z-30 flex shrink-0 items-center justify-center border-r border-border bg-panel2 text-[10px] tabular-nums text-muted"
                style={{ width: ROW_NUM_WIDTH, height: HEADER_HEIGHT }}
              >
                #
              </div>
              {gridColumns.map((gridColumn, colIndex) => {
                const width = widthFor(colIndex);
                const activeSort = sort && sort.col === colIndex ? sort.dir : null;
                if (gridColumn.kind === "virtual") {
                  const virtualColumn = gridColumn.virtualColumn;
                  const pathLabel = formatJsonPathLabel(virtualColumn.path);
                  const sqlPath = formatJsonSqlPath(
                    driver,
                    virtualColumn.sourceColumnName,
                    virtualColumn.path,
                  );
                  return (
                    <div
                      key={`virtual-${virtualColumn.id}`}
                      className="group/header relative flex shrink-0 items-center border-r border-border bg-panel px-1.5"
                      style={{ width, height: HEADER_HEIGHT }}
                      role="columnheader"
                      title={`Virtual column · JSON path: ${pathLabel} · ${sqlPath}`}
                    >
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1 text-left"
                        onClick={() => toggleSort(colIndex)}
                        title={`Sort by ${virtualColumn.name} · JSON path: ${pathLabel}`}
                      >
                        <span className="min-w-0 truncate text-[11px] font-semibold italic">
                          {virtualColumn.name}
                        </span>
                        <span
                          className="shrink-0 rounded-[2px] border border-border bg-[var(--subtle-fill)] px-1 text-[8.5px] font-semibold leading-[13px] text-muted"
                          title={`JSON path: ${pathLabel}`}
                        >
                          JSON
                        </span>
                        {activeSort ? (
                          <span className="ml-auto shrink-0 text-[9px] text-accent">
                            {activeSort === "asc" ? "▲" : "▼"}
                          </span>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        data-column-profile-trigger
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg focus-visible:opacity-100 ${
                          profilePopover?.colIndex === colIndex
                            ? "text-accent opacity-100"
                            : "opacity-0 group-hover/header:opacity-100"
                        }`}
                        title={`Profile ${virtualColumn.name}`}
                        aria-label={`Profile column ${virtualColumn.name}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleProfilePopover(colIndex, event.currentTarget);
                        }}
                      >
                        <Icon name="stats" size={10} />
                      </button>
                      <button
                        type="button"
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg"
                        title="Remove virtual column"
                        aria-label={`Remove virtual column ${virtualColumn.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          handleRemoveVirtualColumn(virtualColumn.id, colIndex);
                        }}
                      >
                        <Icon name="x" size={8} />
                      </button>
                      {profileBars && inlineProfiles.has(colIndex) ? (
                        <ColumnProfileBar profile={inlineProfiles.get(colIndex)!} />
                      ) : null}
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
                }
                const column = gridColumn.column;
                const isPk = pkColumnIndices.has(colIndex);
                return (
                  <div
                    key={`${column.name}-${colIndex}`}
                    className="group/header relative flex shrink-0 items-center border-r border-border px-1.5"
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
                          className="shrink-0 rounded-[2px] bg-accent/10 px-1 text-[8.5px] font-semibold leading-[13px] text-accent"
                          title="Primary key"
                        >
                          PK
                        </span>
                      ) : null}
                      <span
                        className="max-w-[84px] shrink-0 truncate rounded-[3px] bg-[var(--subtle-fill)] px-1 text-[9.5px] leading-[13px] text-muted"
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
                    <button
                      type="button"
                      data-column-profile-trigger
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg focus-visible:opacity-100 ${
                        profilePopover?.colIndex === colIndex
                          ? "text-accent opacity-100"
                          : "opacity-0 group-hover/header:opacity-100"
                      }`}
                      title={`Profile ${column.name}`}
                      aria-label={`Profile column ${column.name}`}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleProfilePopover(colIndex, event.currentTarget);
                      }}
                    >
                      <Icon name="stats" size={10} />
                    </button>
                    {profileBars && inlineProfiles.has(colIndex) ? (
                      <ColumnProfileBar profile={inlineProfiles.get(colIndex)!} />
                    ) : null}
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
                const ref = rowRefs[displayRow];
                if (!ref) return null;
                const isDraft = ref.kind === "draft";
                const draft = isDraft ? stagedInserts[ref.draftIndex] : null;
                const originalRow = ref.kind === "base" ? ref.originalRow : null;
                const row = originalRow !== null ? rows[originalRow] : undefined;
                const isDeleted =
                  ref.kind === "base" && stagedDeletes.includes(ref.originalRow);
                const rowHasEdits =
                  ref.kind === "base" &&
                  columns.some(
                    (_column, colIndex) =>
                      tab.edits[editKey(ref.originalRow, colIndex)] !== undefined,
                  );
                const isWatchAdded =
                  watchHighlights !== null &&
                  highlightVariant !== null &&
                  ref.kind === "base" &&
                  watchHighlights.addedRows.has(ref.originalRow);
                const rowKey =
                  ref.kind === "draft"
                    ? `draft-${ref.draftId}`
                    : `row-${ref.originalRow}`;
                const rowToneClass = isDeleted
                  ? "grid-row grid-row-deleted"
                  : isDraft
                    ? "grid-row grid-row-draft"
                    : isWatchAdded && highlightVariant
                      ? `grid-row grid-row-watch-added-${highlightVariant}`
                      : `grid-row${displayRow % 2 === 1 ? " grid-row-striped" : ""}`;
                const rowClassName = `absolute left-0 top-0 flex border-b border-border/50 ${rowToneClass}`;
                return (
                  <div
                    key={rowKey}
                    className={rowClassName}
                    style={{
                      height: ROW_HEIGHT,
                      width: totalWidth,
                      minWidth: "100%",
                      transform: `translateY(${virtualRow.start - HEADER_HEIGHT}px)`,
                    }}
                    role="row"
                  >
                    <div
                      className={`sticky left-0 z-10 flex shrink-0 cursor-default select-none items-center gap-1 border-r border-border/60 bg-inherit text-[10px] tabular-nums ${
                        isDraft
                          ? "justify-between pl-1 text-success"
                          : isDeleted
                            ? "justify-between pl-1 text-danger"
                            : rowHasEdits
                              ? "justify-between pl-1 text-warn"
                              : "justify-end pr-1.5 text-muted"
                      }`}
                      style={{ width: ROW_NUM_WIDTH, height: ROW_HEIGHT }}
                      onPointerDown={(event) => handleRowNumberPointerDown(event, displayRow)}
                      title={
                        isDraft
                          ? "New staged row (not yet committed)"
                          : isDeleted
                            ? `Row ${(originalRow ?? displayRow) + 1} staged for deletion — click undo to revert`
                            : rowHasEdits
                              ? `Row ${(originalRow ?? displayRow) + 1} has staged edits`
                              : `Row ${(originalRow ?? displayRow) + 1}`
                      }
                    >
                      {isDraft ? (
                        <>
                          <span className="font-semibold">+</span>
                          <button
                            type="button"
                            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] text-success hover:bg-success/15"
                            title="Remove draft row"
                            aria-label="Remove draft row"
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleRemoveDraftRow(ref.draftId);
                            }}
                          >
                            <Icon name="x" size={8} />
                          </button>
                        </>
                      ) : isDeleted && originalRow !== null ? (
                        <>
                          <span className="line-through">{originalRow + 1}</span>
                          <button
                            type="button"
                            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] text-danger/90 hover:bg-danger/20"
                            title={`Undo delete for row ${originalRow + 1}`}
                            aria-label={`Undo delete for row ${originalRow + 1}`}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) => {
                              event.stopPropagation();
                              undoDeleteRow(tabId, originalRow);
                            }}
                          >
                            <Icon name="refresh" size={8} />
                          </button>
                        </>
                      ) : rowHasEdits && originalRow !== null ? (
                        <>
                          <span>{originalRow + 1}</span>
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
                        </>
                      ) : (
                        <span>{(originalRow ?? displayRow) + 1}</span>
                      )}
                    </div>
                    {gridColumns.map((gridColumn, colIndex) => {
                      const column = gridColumn.column;
                      const virtualColumn =
                        gridColumn.kind === "virtual" ? gridColumn.virtualColumn : null;
                      const isVirtual = virtualColumn !== null;
                      let cell: CellValue;
                      let isDefault = false;
                      let isEdited = false;
                      if (gridColumn.kind === "virtual") {
                        cell = virtualCellForRef(
                          ref,
                          gridColumn.index - columns.length,
                        );
                      } else if (ref.kind === "draft") {
                        const raw = draft?.values[colIndex] ?? null;
                        isDefault = raw === null;
                        cell = raw ?? NULL_CELL;
                      } else {
                        const edit = tab.edits[editKey(ref.originalRow, colIndex)];
                        isEdited = edit !== undefined;
                        cell = edit ? edit.value : getCell(row, colIndex);
                      }
                      const width = widthFor(colIndex);
                      const selected =
                        bounds !== null &&
                        displayRow >= bounds.r1 &&
                        displayRow <= bounds.r2 &&
                        colIndex >= bounds.c1 &&
                        colIndex <= bounds.c2;
                      const isEditingCell =
                        !isVirtual &&
                        editing !== null &&
                        editing.colIndex === colIndex &&
                        ((ref.kind === "base" &&
                          editing.target.kind === "base" &&
                          editing.target.originalRow === ref.originalRow) ||
                          (ref.kind === "draft" &&
                            editing.target.kind === "draft" &&
                            editing.target.draftId === ref.draftId));
                      const isNull = !isDefault && cell.type === "null";
                      const isEmptyText =
                        !isDefault && cell.type === "text" && cell.value === "";
                      const numeric =
                        !isDefault && (cell.type === "i64" || cell.type === "f64");
                      const inspectableValue =
                        !isDefault &&
                        (cell.type === "text" ||
                          cell.type === "json" ||
                          cell.type === "bytes")
                          ? cell.value
                          : null;
                      const canInspect = inspectableValue !== null;
                      const isLarge =
                        inspectableValue !== null && inspectableValue.length > 40;
                      const tableColumn = isVirtual
                        ? null
                        : editability.target?.tableColumnsByIndex[colIndex] ?? null;
                      const editorKind = cellEditorKind(
                        isDefault ? undefined : cell,
                        tableColumn,
                      );
                      const columnForeignKey =
                        !isVirtual && ref.kind === "base"
                          ? columnForeignKeys[colIndex] ?? null
                          : null;
                      const canPeekReferencedRow =
                        columnForeignKey !== null && !isNull && !isDeleted;
                      const showAmberEdit =
                        ref.kind === "base" && isEdited && !isDeleted;
                      const isWatchChanged =
                        watchHighlights !== null &&
                        highlightVariant !== null &&
                        ref.kind === "base" &&
                        !isWatchAdded &&
                        watchHighlights.changedCells.has(
                          editKey(ref.originalRow, colIndex),
                        );
                      const fullDisplayText = isDefault
                        ? "DEFAULT"
                        : isNull
                          ? "NULL"
                          : isEmptyText
                            ? '""'
                            : formatCellValue(cell);
                      const displayText =
                        fullDisplayText.length > 400
                          ? `${fullDisplayText.slice(0, 400)}…`
                          : fullDisplayText;
                      const isLikelyClipped =
                        canInspect &&
                        (isLarge || fullDisplayText.length * 6.6 > width - 22);
                      const valueTitle = isDefault
                        ? "DEFAULT (column omitted from INSERT)"
                        : isNull
                          ? "NULL"
                          : isEmptyText
                            ? "Empty string"
                            : isLikelyClipped
                              ? "Truncated preview — hover and click the inspect button to view the full value"
                              : fullDisplayText;
                      const cellTitle = isEditingCell
                        ? undefined
                        : [
                            valueTitle,
                            virtualColumn
                              ? `Virtual column · JSON path: ${formatJsonPathLabel(virtualColumn.path)}`
                              : null,
                            isDeleted ? "Row staged for deletion" : null,
                            canPeekReferencedRow && columnForeignKey
                              ? `⌘-click to peek referenced row in ${formatForeignKeyTarget(columnForeignKey)}`
                              : null,
                            isVirtual
                              ? "Virtual column · double-click to inspect"
                              : isDeleted
                                ? "Undo the staged delete to edit this row"
                                : editability.editable
                                  ? editorKind === "bytes"
                                    ? "Binary values are read-only in this version"
                                    : isDefault
                                      ? "Double-click or press Enter to override DEFAULT"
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
                        !isEditingCell && showAmberEdit
                          ? "bg-warn/10 shadow-[inset_0_0_0_1px_var(--warn)]"
                          : "",
                        !isEditingCell &&
                        selected &&
                        !showAmberEdit
                          ? "bg-[var(--selection)] shadow-[inset_0_0_0_1px_var(--selection-border)]"
                          : "",
                        !isEditingCell && selected && showAmberEdit
                          ? "ring-1 ring-inset ring-[var(--selection-border)]"
                          : "",
                        isWatchChanged && highlightVariant
                          ? `grid-cell-watch-changed-${highlightVariant}`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" ");
                      return (
                        <div
                          key={
                            virtualColumn
                              ? `virtual-${virtualColumn.id}-${colIndex}`
                              : `${column.name}-${colIndex}`
                          }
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
                            if (ref.kind === "base" && isDeleted) return;
                            if (
                              !isVirtual &&
                              editability.editable &&
                              editability.target &&
                              editorKind !== "bytes"
                            ) {
                              openEditor(displayRow, colIndex);
                            } else if (!isDefault) {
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
                                key={`${ref.kind === "draft" ? ref.draftId : ref.originalRow}:${editing.colIndex}`}
                                kind={editing.kind}
                                initialCell={editing.cell}
                                columnName={column.name}
                                startsNull={editing.isDefault ? false : undefined}
                                allowDefault={editing.target.kind === "draft"}
                                onDefault={
                                  editing.target.kind === "draft"
                                    ? () => {
                                        if (editing.target.kind === "draft") {
                                          setStagedRowCell(
                                            tabId,
                                            editing.target.draftId,
                                            editing.colIndex,
                                            null,
                                          );
                                        }
                                        setEditing(null);
                                      }
                                    : undefined
                                }
                                onCommit={(value) => {
                                  if (editing.target.kind === "draft") {
                                    setStagedRowCell(
                                      tabId,
                                      editing.target.draftId,
                                      editing.colIndex,
                                      value,
                                    );
                                  } else {
                                    const originalCell = getCell(
                                      rows[editing.target.originalRow],
                                      editing.colIndex,
                                    );
                                    stageEdit(
                                      tabId,
                                      editing.target.originalRow,
                                      editing.colIndex,
                                      originalCell,
                                      value,
                                    );
                                  }
                                  setEditing(null);
                                }}
                                onCancel={() => setEditing(null)}
                              />
                            </div>
                          ) : (
                            <>
                              <span
                                className={`min-w-0 truncate ${
                                  isDeleted
                                    ? "line-through"
                                    : isDefault
                                      ? "italic text-faint/80"
                                      : isNull
                                        ? "italic text-faint"
                                        : isEmptyText
                                          ? "text-faint"
                                          : ""
                                }`}
                              >
                                {displayText}
                              </span>
                              {ref.kind === "draft" && !isDefault && !isVirtual ? (
                                <button
                                  type="button"
                                  className="ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-success/80 hover:bg-success/15 hover:text-success"
                                  title="Reset cell to DEFAULT (omit from INSERT)"
                                  aria-label={`Reset ${column.name} to DEFAULT`}
                                  onPointerDown={(event) => event.stopPropagation()}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setStagedRowCell(
                                      tabId,
                                      ref.draftId,
                                      colIndex,
                                      null,
                                    );
                                  }}
                                >
                                  <Icon name="x" size={9} />
                                </button>
                              ) : null}
                              {ref.kind === "base" && showAmberEdit ? (
                                <button
                                  type="button"
                                  className="ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-warn/90 hover:bg-warn/20 hover:text-warn"
                                  title="Revert cell to original value (Escape)"
                                  aria-label={`Revert ${column.name}`}
                                  onPointerDown={(event) => event.stopPropagation()}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    revertEdit(tabId, ref.originalRow, colIndex);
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
                              {canInspect ? (
                                <button
                                  type="button"
                                  className={`ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--subtle-fill-hover)] hover:text-fg focus-visible:opacity-100 ${
                                    selected
                                      ? "opacity-100"
                                      : "opacity-0 group-hover/cell:opacity-100"
                                  }`}
                                  title="Inspect full value"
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
            driver={driver}
            sourceColumnName={inspector.sourceColumnName}
            basePath={inspector.basePath}
            onPromote={handlePromotePath}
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

      {profilePopover && openProfileColumn && openProfile ? (
        <ColumnProfilePopover
          panelRef={profilePopoverRef}
          column={openProfileColumn.column}
          profile={openProfile}
          activeFilter={
            localFilters.find(
              (filter) => filter.columnIndex === profilePopover.colIndex,
            ) ?? null
          }
          canFilter={openProfileColumn.kind === "base"}
          left={profilePopover.left}
          top={profilePopover.top}
          onFilter={(value) => {
            if (openProfileColumn.kind !== "base") return;
            const existing = localFilters.find(
              (filter) => filter.columnIndex === profilePopover.colIndex,
            );
            if (existing && filterValuesEqual(existing.value, value)) {
              removeLocalFilter(tabId, profilePopover.colIndex);
            } else {
              setLocalFilter(tabId, {
                columnIndex: profilePopover.colIndex,
                columnName: openProfileColumn.column.name,
                value,
              });
            }
          }}
          onClose={() => setProfilePopover(null)}
        />
      ) : null}

      {contextMenu ? (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="Result actions"
          className="fixed z-[70] w-[232px] rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {editability.editable && editability.target ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-success hover:bg-success/10"
                onClick={handleAddStagedRow}
              >
                <Icon name="plus" size={10} />
                <span>Add Row</span>
              </button>
              {contextRowRef?.kind === "base" ? (
                contextBaseDeleted ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                    onClick={() => {
                      if (contextMenu.displayRow !== null) {
                        handleUndoDeleteRow(contextMenu.displayRow);
                      }
                    }}
                  >
                    <Icon name="refresh" size={10} className="text-danger" />
                    <span>Undo Delete Row</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                      onClick={() => {
                        if (contextMenu.displayRow !== null) {
                          handleDuplicateRow(contextMenu.displayRow);
                        }
                      }}
                    >
                      <Icon name="copy" size={10} className="text-muted" />
                      <span>Duplicate Row</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-danger hover:bg-danger/10"
                      onClick={() => {
                        if (contextMenu.displayRow !== null) {
                          handleDeleteRow(contextMenu.displayRow);
                        }
                      }}
                    >
                      <Icon name="trash" size={10} />
                      <span>Delete Row</span>
                    </button>
                  </>
                )
              ) : contextRowRef?.kind === "draft" ? (
                <>
                  {contextDraft &&
                  contextMenu.col !== null &&
                  contextDraftCellExplicit ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
                      onClick={() => {
                        if (
                          contextRowRef.kind === "draft" &&
                          contextMenu.col !== null
                        ) {
                          setStagedRowCell(
                            tabId,
                            contextRowRef.draftId,
                            contextMenu.col,
                            null,
                          );
                        }
                        setContextMenu(null);
                      }}
                    >
                      <Icon name="refresh" size={10} className="text-success" />
                      <span>Set Cell to DEFAULT</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-danger hover:bg-danger/10"
                    onClick={() => handleRemoveDraftRow(contextRowRef.draftId)}
                  >
                    <Icon name="trash" size={10} />
                    <span>Remove Draft Row</span>
                  </button>
                </>
              ) : null}
              <div role="separator" className="my-1 h-px bg-border" />
            </>
          ) : null}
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

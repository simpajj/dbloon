import type { CellValue, ColumnMeta } from "../bindings";
import { cellValuesEqual } from "./edits";

export type RowDiff = {
  /** `rowIndex:colIndex` keys (using the next snapshot's row/column indices). */
  changedCells: Set<string>;
  /** Row indices present in the next snapshot but not matched in the previous one. */
  addedRows: Set<number>;
  /** Number of previous-snapshot rows that disappeared. */
  removedCount: number;
};

export type RowDiffOptions = {
  /** Result-column indices that make up the primary key. */
  pkIndices?: readonly number[] | null;
  /** Primary-key column names, resolved against the next snapshot's columns. */
  pkColumns?: readonly string[] | null;
};

function nullCell(): CellValue {
  return { type: "null" };
}

/**
 * Lossless, tagged serialization of a `CellValue` for composite keys and
 * comparisons. 64-bit integers stay exact decimal strings and are never
 * coerced through `Number()`.
 */
export function serializeCellValue(cell: CellValue | null | undefined): string {
  if (!cell || cell.type === "null") return "null";
  switch (cell.type) {
    case "bool":
      return cell.value ? "bool:true" : "bool:false";
    case "i64":
      return `i64:${cell.value}`;
    case "f64":
      return `f64:${String(cell.value)}`;
    case "text":
      return `text:${cell.value}`;
    case "json":
      return `json:${cell.value}`;
    case "bytes":
      return `bytes:${cell.value}`;
  }
}

function rowKey(
  row: readonly CellValue[] | undefined,
  pkIndices: readonly number[],
): string {
  const parts: string[] = [];
  for (const index of pkIndices) {
    parts.push(serializeCellValue(row?.[index]));
  }
  return JSON.stringify(parts);
}

function columnsMatch(
  prevColumns: readonly ColumnMeta[],
  nextColumns: readonly ColumnMeta[],
): boolean {
  if (prevColumns.length !== nextColumns.length) return false;
  for (let index = 0; index < prevColumns.length; index += 1) {
    if (prevColumns[index]?.name !== nextColumns[index]?.name) return false;
  }
  return true;
}

function resolvePkIndices(
  prevColumns: readonly ColumnMeta[],
  nextColumns: readonly ColumnMeta[],
  optionOrIndices?: readonly number[] | RowDiffOptions | null,
): number[] | null {
  let pkIndices: readonly number[] | null | undefined;
  let pkColumns: readonly string[] | null | undefined;

  if (Array.isArray(optionOrIndices)) {
    pkIndices = optionOrIndices;
  } else if (optionOrIndices) {
    const options = optionOrIndices as RowDiffOptions;
    pkIndices = options.pkIndices;
    pkColumns = options.pkColumns;
  }

  if (pkIndices && pkIndices.length > 0) {
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const index of pkIndices) {
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= prevColumns.length ||
        index >= nextColumns.length
      ) {
        return null;
      }
      if (!seen.has(index)) {
        seen.add(index);
        unique.push(index);
      }
    }
    return unique.length > 0 ? unique : null;
  }

  if (pkColumns && pkColumns.length > 0) {
    const resolved: number[] = [];
    const seen = new Set<number>();
    for (const name of pkColumns) {
      const index = nextColumns.findIndex((column) => column.name === name);
      if (index < 0 || index >= prevColumns.length) return null;
      if (!seen.has(index)) {
        seen.add(index);
        resolved.push(index);
      }
    }
    return resolved.length > 0 ? resolved : null;
  }

  const flagged: number[] = [];
  nextColumns.forEach((column, index) => {
    if (column.primaryKey && index < prevColumns.length) flagged.push(index);
  });
  return flagged.length > 0 ? flagged : null;
}

function compareRowsAt(
  prevRow: readonly CellValue[] | undefined,
  nextRow: readonly CellValue[] | undefined,
  nextRowIndex: number,
  columnCount: number,
  changedCells: Set<string>,
): void {
  for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
    const previous = prevRow?.[columnIndex] ?? nullCell();
    const next = nextRow?.[columnIndex] ?? nullCell();
    if (!cellValuesEqual(previous, next)) {
      changedCells.add(`${nextRowIndex}:${columnIndex}`);
    }
  }
}

/**
 * Compares two result snapshots.
 *
 * When primary-key column indices/names are known, rows are matched by an
 * exact composite-key string (preferred). Otherwise rows are matched
 * positionally only when the result column names and order are unchanged.
 */
export function diffResultRows(
  prevColumns: readonly ColumnMeta[],
  prevRows: readonly (readonly CellValue[])[],
  nextColumns: readonly ColumnMeta[],
  nextRows: readonly (readonly CellValue[])[],
  optionOrIndices?: readonly number[] | RowDiffOptions | null,
): RowDiff {
  const changedCells = new Set<string>();
  const addedRows = new Set<number>();
  let removedCount = 0;

  const pkIndices = resolvePkIndices(prevColumns, nextColumns, optionOrIndices);
  const columnCount =
    nextColumns.length > 0
      ? nextColumns.length
      : Math.max(
          prevColumns.length,
          prevRows[0]?.length ?? 0,
          nextRows[0]?.length ?? 0,
        );

  if (pkIndices) {
    const previousByKey = new Map<string, number>();
    for (let rowIndex = 0; rowIndex < prevRows.length; rowIndex += 1) {
      const key = rowKey(prevRows[rowIndex], pkIndices);
      if (!previousByKey.has(key)) previousByKey.set(key, rowIndex);
    }

    const matchedPrevious = new Set<number>();
    for (let rowIndex = 0; rowIndex < nextRows.length; rowIndex += 1) {
      const key = rowKey(nextRows[rowIndex], pkIndices);
      const previousIndex = previousByKey.get(key);
      if (previousIndex === undefined || matchedPrevious.has(previousIndex)) {
        addedRows.add(rowIndex);
        continue;
      }
      matchedPrevious.add(previousIndex);
      compareRowsAt(
        prevRows[previousIndex],
        nextRows[rowIndex],
        rowIndex,
        columnCount,
        changedCells,
      );
    }
    removedCount = prevRows.length - matchedPrevious.size;
    return { changedCells, addedRows, removedCount };
  }

  if (!columnsMatch(prevColumns, nextColumns)) {
    for (let rowIndex = 0; rowIndex < nextRows.length; rowIndex += 1) {
      addedRows.add(rowIndex);
    }
    return { changedCells, addedRows, removedCount: prevRows.length };
  }

  const sharedRows = Math.min(prevRows.length, nextRows.length);
  for (let rowIndex = 0; rowIndex < sharedRows; rowIndex += 1) {
    compareRowsAt(
      prevRows[rowIndex],
      nextRows[rowIndex],
      rowIndex,
      columnCount,
      changedCells,
    );
  }
  for (let rowIndex = sharedRows; rowIndex < nextRows.length; rowIndex += 1) {
    addedRows.add(rowIndex);
  }
  removedCount = Math.max(0, prevRows.length - nextRows.length);
  return { changedCells, addedRows, removedCount };
}

/** Alias kept for call sites that prefer the shorter name. */
export const diffRows = diffResultRows;

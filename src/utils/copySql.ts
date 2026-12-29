import type { CellValue, ColumnMeta, DbDriver } from "../bindings";
import { quoteIdentifier } from "./sql";

export type SqlCoordinate = { row: number; col: number };

export type SqlTableName =
  | string
  | readonly string[]
  | { schema?: string | null; name: string };

export type SqlColumnInput = string | Pick<ColumnMeta, "name">;

export type SqlSelectionInput =
  | ReadonlyArray<SqlCoordinate | readonly [number, number]>
  | {
      rows?: readonly number[];
      columns?: readonly number[];
      rowIndices?: readonly number[];
      columnIndices?: readonly number[];
    }
  | null
  | undefined;

const TABLE_PLACEHOLDER = "table_name";
const NULL_CELL: CellValue = { type: "null" };
const ALREADY_QUOTED_QUALIFIED = /^"(?:[^"]|"")*"(?:\."(?:[^"]|"")*")*$/;

/**
 * Quotes a string as a SQL string literal, escaping embedded single quotes by
 * doubling them (standard SQL, valid for both PostgreSQL and SQLite).
 */
export function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Formats a table reference with double-quoted identifiers. Plain strings are
 * treated as a single identifier (except for an already-quoted or simple
 * dotted `schema.table` form); pass an object or parts array for explicit
 * schema qualification. Missing/blank names fall back to `"table_name"`.
 */
export function formatSqlTableName(tableName: SqlTableName | null | undefined): string {
  if (tableName === null || tableName === undefined) {
    return quoteIdentifier(TABLE_PLACEHOLDER);
  }
  if (typeof tableName === "string") {
    const trimmed = tableName.trim();
    if (trimmed.length === 0) return quoteIdentifier(TABLE_PLACEHOLDER);
    if (ALREADY_QUOTED_QUALIFIED.test(trimmed)) return trimmed;
    if (trimmed.includes(".") && !trimmed.includes('"')) {
      const parts = trimmed.split(".").map((part) => part.trim());
      if (parts.every((part) => part.length > 0)) {
        return parts.map(quoteIdentifier).join(".");
      }
    }
    return quoteIdentifier(trimmed);
  }
  if (Array.isArray(tableName)) {
    const parts = (tableName as readonly string[])
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length === 0) return quoteIdentifier(TABLE_PLACEHOLDER);
    return parts.map(quoteIdentifier).join(".");
  }
  const objectName = tableName as { schema?: string | null; name: string };
  const name = typeof objectName.name === "string" ? objectName.name.trim() : "";
  if (name.length === 0) return quoteIdentifier(TABLE_PLACEHOLDER);
  const schema =
    typeof objectName.schema === "string" ? objectName.schema.trim() : "";
  if (schema.length > 0) {
    return `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`;
  }
  return quoteIdentifier(name);
}

function base64ToHex(value: string): string {
  const clean = value.replace(/\s+/g, "");
  const bytes: number[] = [];
  let accum = 0;
  let accumBits = 0;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (const ch of clean) {
    if (ch === "=") break;
    let digit: number;
    if (ch === "-") {
      digit = 62;
    } else if (ch === "_") {
      digit = 63;
    } else {
      digit = alphabet.indexOf(ch);
    }
    if (digit < 0) {
      throw new Error("Invalid base64 data in bytes cell.");
    }
    accum = (accum << 6) | digit;
    accumBits += 6;
    if (accumBits >= 8) {
      accumBits -= 8;
      bytes.push((accum >> accumBits) & 0xff);
      accum &= accumBits === 0 ? 0 : (1 << accumBits) - 1;
    }
  }
  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function formatSqlFloat(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error("Non-finite floating-point values cannot be encoded as SQL literals.");
  }
  if (Object.is(value, -0)) return "-0";
  return String(value);
}

/**
 * Lossless SQL literal encoding for a `CellValue`:
 * - `i64` is emitted as its exact decimal string (never passed through `Number()`)
 * - `json` is emitted as its raw JSON text, not parsed and re-encoded
 * - `bytes` is decoded from base64 into a hex bytea/blob literal
 * - PostgreSQL and SQLite booleans differ (`TRUE`/`FALSE` vs `1`/`0`)
 */
export function formatSqlLiteral(driver: DbDriver, cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "NULL";
    case "bool":
      if (driver === "postgres") return cell.value ? "TRUE" : "FALSE";
      return cell.value ? "1" : "0";
    case "i64":
      return cell.value;
    case "f64":
      return formatSqlFloat(cell.value);
    case "text":
      return quoteSqlString(cell.value);
    case "json":
      return quoteSqlString(cell.value);
    case "bytes": {
      const hex = base64ToHex(cell.value);
      if (driver === "postgres") return `'\\x${hex}'::bytea`;
      return `X'${hex}'`;
    }
  }
}

function columnName(column: SqlColumnInput): string {
  return typeof column === "string" ? column : column.name;
}

function normalizeSelection(
  selectedCoords: SqlSelectionInput,
  rowCount: number,
  colCount: number,
): SqlCoordinate[] {
  const raw: SqlCoordinate[] = [];
  if (!selectedCoords) return [];

  if (Array.isArray(selectedCoords)) {
    for (const entry of selectedCoords) {
      if (Array.isArray(entry)) {
        const tuple = entry as unknown as readonly [number, number];
        raw.push({ row: tuple[0], col: tuple[1] });
      } else if (entry && typeof entry === "object") {
        const coord = entry as SqlCoordinate;
        raw.push({ row: coord.row, col: coord.col });
      }
    }
  } else if (typeof selectedCoords === "object") {
    const selection = selectedCoords as {
      rows?: readonly number[];
      columns?: readonly number[];
      rowIndices?: readonly number[];
      columnIndices?: readonly number[];
    };
    const rows = selection.rows ?? selection.rowIndices ?? [];
    const columns = selection.columns ?? selection.columnIndices ?? [];
    for (const row of rows) {
      for (const col of columns) {
        raw.push({ row, col });
      }
    }
  }

  const seen = new Set<string>();
  const result: SqlCoordinate[] = [];
  for (const coord of raw) {
    if (
      !Number.isInteger(coord.row) ||
      !Number.isInteger(coord.col) ||
      coord.row < 0 ||
      coord.col < 0 ||
      coord.row >= rowCount ||
      coord.col >= colCount
    ) {
      continue;
    }
    const key = `${coord.row}:${coord.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(coord);
  }
  return result;
}

type RowSelection = { row: number; cols: number[] };

function groupByRow(cells: readonly SqlCoordinate[]): RowSelection[] {
  const byRow = new Map<number, Set<number>>();
  const order: number[] = [];
  for (const cell of cells) {
    let cols = byRow.get(cell.row);
    if (!cols) {
      cols = new Set<number>();
      byRow.set(cell.row, cols);
      order.push(cell.row);
    }
    cols.add(cell.col);
  }
  return order.map((row) => ({
    row,
    cols: [...(byRow.get(row) ?? new Set<number>())].sort((a, b) => a - b),
  }));
}

function cellAt(
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  row: number,
  col: number,
): CellValue {
  return rows[row]?.[col] ?? NULL_CELL;
}

function cellEqualityClause(
  driver: DbDriver,
  column: string,
  cell: CellValue,
): string {
  const ident = quoteIdentifier(column);
  if (cell.type === "null") return `${ident} IS NULL`;
  return `${ident} = ${formatSqlLiteral(driver, cell)}`;
}

function insertParts(
  _driver: DbDriver,
  tableName: SqlTableName | null | undefined,
  columns: ReadonlyArray<SqlColumnInput>,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  selectedCoords: SqlSelectionInput,
): {
  table: string;
  columnList: string;
  groups: RowSelection[];
  columnIndices: number[];
  names: string[];
} | null {
  const names = columns.map(columnName);
  const cells = normalizeSelection(selectedCoords, rows.length, names.length);
  if (cells.length === 0) return null;
  const groups = groupByRow(cells);
  const columnIndices = [...new Set(cells.map((cell) => cell.col))].sort(
    (a, b) => a - b,
  );
  return {
    table: formatSqlTableName(tableName),
    columnList: columnIndices
      .map((index) => quoteIdentifier(names[index] ?? ""))
      .join(", "),
    groups,
    columnIndices,
    names,
  };
}

function rowValues(
  driver: DbDriver,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  row: number,
  columnIndices: readonly number[],
): string {
  return columnIndices
    .map((index) => formatSqlLiteral(driver, cellAt(rows, row, index)))
    .join(", ");
}

/** SQL `INSERT` statements, one single-row statement per selected row. */
export function toSqlInsert(
  driver: DbDriver,
  tableName: SqlTableName | null | undefined,
  columns: ReadonlyArray<SqlColumnInput>,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  selectedCoords: SqlSelectionInput,
  _pkColumns?: readonly string[],
): string {
  const parts = insertParts(driver, tableName, columns, rows, selectedCoords);
  if (!parts) return "";
  return parts.groups
    .map(
      (group) =>
        `INSERT INTO ${parts.table} (${parts.columnList}) VALUES (${rowValues(
          driver,
          rows,
          group.row,
          parts.columnIndices,
        )});`,
    )
    .join("\n");
}

/** SQL multi-row `INSERT`, one statement with a tuple per selected row. */
export function toSqlInsertMultiRow(
  driver: DbDriver,
  tableName: SqlTableName | null | undefined,
  columns: ReadonlyArray<SqlColumnInput>,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  selectedCoords: SqlSelectionInput,
  _pkColumns?: readonly string[],
): string {
  const parts = insertParts(driver, tableName, columns, rows, selectedCoords);
  if (!parts) return "";
  const tuples = parts.groups.map(
    (group) => `(${rowValues(driver, rows, group.row, parts.columnIndices)})`,
  );
  return `INSERT INTO ${parts.table} (${parts.columnList}) VALUES ${tuples.join(", ")};`;
}

function findColumnIndex(
  names: readonly string[],
  target: string,
  driver: DbDriver,
): number {
  const exact = names.indexOf(target);
  if (exact !== -1) return exact;
  if (driver === "sqlite") {
    const lower = target.toLowerCase();
    return names.findIndex((name) => name.toLowerCase() === lower);
  }
  return -1;
}

/**
 * SQL `UPDATE` statements for selected rows. When primary key metadata is
 * available (and every PK column is present in the result), the PK columns are
 * used in `WHERE` and excluded from `SET` when other selected columns exist.
 * Otherwise it falls back to matching on non-selected columns (or all columns
 * when every column is selected) with a leading SQL comment.
 */
export function toSqlUpdate(
  driver: DbDriver,
  tableName: SqlTableName | null | undefined,
  columns: ReadonlyArray<SqlColumnInput>,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  selectedCoords: SqlSelectionInput,
  pkColumns?: readonly string[],
): string {
  const names = columns.map(columnName);
  const cells = normalizeSelection(selectedCoords, rows.length, names.length);
  if (cells.length === 0) return "";
  const groups = groupByRow(cells);
  const table = formatSqlTableName(tableName);

  const pkList = (pkColumns ?? []).map((column) => column.trim()).filter(Boolean);
  const pkIndices = pkList.map((column) => findColumnIndex(names, column, driver));
  const pkUsable =
    pkList.length > 0 && pkIndices.length === pkList.length && pkIndices.every((index) => index >= 0);

  let fallbackComment: string | null = null;
  const statements = groups.map((group) => {
    let setIndices: number[];
    let keyIndices: number[];
    if (pkUsable) {
      keyIndices = pkIndices;
      const keySet = new Set(keyIndices);
      setIndices = group.cols.filter((col) => !keySet.has(col));
      if (setIndices.length === 0) setIndices = group.cols;
    } else {
      const selectedSet = new Set(group.cols);
      const allIndices = names.map((_name, index) => index);
      const nonSelected = allIndices.filter((index) => !selectedSet.has(index));
      keyIndices = nonSelected.length > 0 ? nonSelected : allIndices;
      setIndices = group.cols;
      fallbackComment =
        nonSelected.length > 0
          ? "-- No primary key metadata available; matching on non-selected columns."
          : "-- No primary key metadata available; matching on all columns.";
    }

    const setClauses = setIndices.map(
      (index) =>
        `${quoteIdentifier(names[index] ?? "")} = ${formatSqlLiteral(
          driver,
          cellAt(rows, group.row, index),
        )}`,
    );
    const whereClauses = keyIndices.map((index) =>
      cellEqualityClause(driver, names[index] ?? "", cellAt(rows, group.row, index)),
    );
    return `UPDATE ${table} SET ${setClauses.join(", ")} WHERE ${whereClauses.join(" AND ")};`;
  });

  const body = statements.join("\n");
  return fallbackComment ? `${fallbackComment}\n${body}` : body;
}

/**
 * Exact-row-match `WHERE` predicate for selected cells, joined with `OR`
 * across multiple rows and using `IS NULL` for `NULL` values.
 */
export function toSqlWhere(
  driver: DbDriver,
  _tableName: SqlTableName | null | undefined,
  columns: ReadonlyArray<SqlColumnInput>,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  selectedCoords: SqlSelectionInput,
  _pkColumns?: readonly string[],
): string {
  const names = columns.map(columnName);
  const cells = normalizeSelection(selectedCoords, rows.length, names.length);
  if (cells.length === 0) return "";
  const groups = groupByRow(cells);
  const predicates = groups.map((group) => {
    const clauses = group.cols.map((col) =>
      cellEqualityClause(driver, names[col] ?? "", cellAt(rows, group.row, col)),
    );
    if (groups.length > 1 && clauses.length > 1) {
      return `(${clauses.join(" AND ")})`;
    }
    return clauses.join(" AND ");
  });
  return predicates.join(" OR ");
}

/**
 * Single-column `IN (...)` predicate for selected cells. Values are
 * deduplicated while preserving row order; `NULL` values become an appended
 * `OR "col" IS NULL` (or a standalone `IS NULL` when only NULLs are selected).
 */
export function toSqlInList(
  driver: DbDriver,
  _tableName: SqlTableName | null | undefined,
  columns: ReadonlyArray<SqlColumnInput>,
  rows: ReadonlyArray<ReadonlyArray<CellValue>>,
  selectedCoords: SqlSelectionInput,
  _pkColumns?: readonly string[],
): string {
  const names = columns.map(columnName);
  const cells = normalizeSelection(selectedCoords, rows.length, names.length);
  if (cells.length === 0) return "";
  const selectedColumns = new Set(cells.map((cell) => cell.col));
  if (selectedColumns.size !== 1) {
    throw new Error("SQL IN (...) requires selecting cells from a single column.");
  }
  const colIndex = cells[0]?.col ?? 0;
  const ident = quoteIdentifier(names[colIndex] ?? "");
  const seen = new Set<string>();
  const literals: string[] = [];
  let hasNull = false;
  for (const cell of cells) {
    const value = cellAt(rows, cell.row, colIndex);
    if (value.type === "null") {
      hasNull = true;
      continue;
    }
    const literal = formatSqlLiteral(driver, value);
    if (seen.has(literal)) continue;
    seen.add(literal);
    literals.push(literal);
  }
  if (literals.length === 0) return `${ident} IS NULL`;
  const inList = `${ident} IN (${literals.join(", ")})`;
  if (hasNull) return `(${inList} OR ${ident} IS NULL)`;
  return inList;
}

// Readable aliases for callers that prefer builder-style names.
export const formatSqlValue = formatSqlLiteral;
export const toSqlLiteral = formatSqlLiteral;

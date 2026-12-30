import type { CellValue } from "../bindings";

export type CopyFormat = "tsv" | "csv" | "json";

export type SerializeRowsOptions = {
  columns?: string[];
  includeHeader?: boolean;
};

export function isNullCell(cell: CellValue): cell is { type: "null" } {
  return cell.type === "null";
}

export function isNumericCell(cell: CellValue): boolean {
  return cell.type === "i64" || cell.type === "f64";
}

function formatF64(value: number): string {
  if (Object.is(value, -0)) return "-0";
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  return String(value);
}

/**
 * Human-readable display text for a cell. `i64` values are returned verbatim
 * and never pass through `Number()`.
 */
export function formatCellValue(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "NULL";
    case "bool":
      return cell.value ? "true" : "false";
    case "i64":
      return cell.value;
    case "f64":
      return formatF64(cell.value);
    case "text":
      return cell.value;
    case "json":
      return cell.value;
    case "bytes":
      return cell.value;
  }
}

/**
 * Exact textual payload used when copying a single cell. `NULL` copies as an
 * empty string; every other value keeps its exact wire text.
 */
export function cellCopyText(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "";
    case "bool":
      return cell.value ? "true" : "false";
    case "i64":
      return cell.value;
    case "f64":
      return formatF64(cell.value);
    case "text":
      return cell.value;
    case "json":
      return cell.value;
    case "bytes":
      return cell.value;
  }
}

function parseI64(value: string): bigint | null {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/** Compare two canonical signed decimal i64 strings using BigInt. */
export function compareI64Strings(a: string, b: string): number {
  const ai = parseI64(a);
  const bi = parseI64(b);
  if (ai !== null && bi !== null) {
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareI64ToF64(i64: string, f64: number): number {
  const integer = parseI64(i64);
  if (integer === null) {
    const other = formatF64(f64);
    return i64 < other ? -1 : i64 > other ? 1 : 0;
  }
  if (Number.isNaN(f64)) return 1;
  if (f64 === Infinity) return -1;
  if (f64 === -Infinity) return 1;

  const truncated = Math.trunc(f64);
  const truncatedBigInt = BigInt(truncated);
  if (integer < truncatedBigInt) return -1;
  if (integer > truncatedBigInt) return 1;
  if (f64 === truncated) return 0;
  // Same integer part: a positive fraction makes the float larger, a negative
  // fraction makes it smaller (truncation is toward zero).
  return f64 > truncated ? -1 : 1;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNonNull(a: CellValue, b: CellValue): number {
  if (a.type === "i64" || a.type === "f64") {
    if (b.type === "i64" || b.type === "f64") {
      if (a.type === "i64" && b.type === "i64") return compareI64Strings(a.value, b.value);
      if (a.type === "f64" && b.type === "f64") {
        return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
      }
      if (a.type === "i64" && b.type === "f64") return compareI64ToF64(a.value, b.value);
      if (a.type === "f64" && b.type === "i64") return -compareI64ToF64(b.value, a.value);
    }
  }

  const aRank = cellSortRank(a);
  const bRank = cellSortRank(b);
  if (aRank !== bRank) return aRank < bRank ? -1 : 1;

  if (a.type === "bool" && b.type === "bool") {
    return a.value === b.value ? 0 : a.value ? 1 : -1;
  }
  if (a.type === "text" && b.type === "text") return compareStrings(a.value, b.value);
  if (a.type === "json" && b.type === "json") return compareStrings(a.value, b.value);
  if (a.type === "bytes" && b.type === "bytes") return compareStrings(a.value, b.value);
  return compareStrings(formatCellValue(a), formatCellValue(b));
}

function cellSortRank(cell: CellValue): number {
  switch (cell.type) {
    case "bool":
      return 0;
    case "i64":
    case "f64":
      return 1;
    case "text":
      return 2;
    case "json":
      return 3;
    case "bytes":
      return 4;
    case "null":
      return 5;
  }
}

/**
 * Sort comparator for cells. `i64` uses BigInt, `f64` numeric comparison,
 * `text`/`json`/`bytes` lexicographic comparison. NULLs always sort last,
 * regardless of direction, so toggling sort never buries non-null data.
 */
export function compareCells(a: CellValue, b: CellValue, direction: "asc" | "desc" = "asc"): number {
  const aNull = a.type === "null";
  const bNull = b.type === "null";
  if (aNull || bNull) {
    if (aNull && bNull) return 0;
    return aNull ? 1 : -1;
  }
  const result = compareNonNull(a, b);
  if (result === 0) return 0;
  return direction === "desc" ? -result : result;
}

function escapeDelimitedField(cell: CellValue, delimiter: string): string {
  if (cell.type === "null") return "";
  const raw = formatCellValue(cell);
  // An empty string is explicitly quoted so it stays distinguishable from NULL
  // (which is an unquoted empty field).
  const needsQuotes =
    raw.length === 0 ||
    raw.includes('"') ||
    raw.includes(delimiter) ||
    raw.includes("\n") ||
    raw.includes("\r");
  if (!needsQuotes) return raw;
  return `"${raw.replace(/"/g, '""')}"`;
}

function textCell(value: string): CellValue {
  return { type: "text", value };
}

function rowsToDelimited(rows: CellValue[][], delimiter: string): string {
  return rows.map((row) => row.map((cell) => escapeDelimitedField(cell, delimiter)).join(delimiter)).join("\n");
}

export function toTSV(rows: CellValue[][], options: SerializeRowsOptions = {}): string {
  const out = options.includeHeader && options.columns ? [[...options.columns.map(textCell)], ...rows] : rows;
  return rowsToDelimited(out, "\t");
}

export function toCSV(rows: CellValue[][], options: SerializeRowsOptions = {}): string {
  const out = options.includeHeader && options.columns ? [[...options.columns.map(textCell)], ...rows] : rows;
  return rowsToDelimited(out, ",");
}

function i64ToJsonLiteral(value: string): string {
  // Canonical signed decimal strings are emitted as exact JSON number tokens
  // without ever going through Number(). This preserves all 64 bits in the
  // copied text.
  return /^-?(?:0|[1-9]\d*)$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Custom lossless JSON encoder for a single cell.
 * - i64 is written as an exact decimal token (never `Number()`)
 * - json values are embedded as their raw JSON text, not parsed and re-encoded
 * - bytes remain base64 strings
 */
export function cellToJsonLiteral(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "null";
    case "bool":
      return cell.value ? "true" : "false";
    case "i64":
      return i64ToJsonLiteral(cell.value);
    case "f64": {
      if (!Number.isFinite(cell.value)) return JSON.stringify(formatF64(cell.value));
      const literal = JSON.stringify(cell.value);
      return literal ?? "null";
    }
    case "text":
      return JSON.stringify(cell.value);
    case "json":
      return cell.value.trim().length > 0 ? cell.value : "null";
    case "bytes":
      return JSON.stringify(cell.value);
  }
}

export function toJSON(rows: CellValue[][]): string {
  const body = rows
    .map((row) => `[${row.map((cell) => cellToJsonLiteral(cell)).join(",")}]`)
    .join(",");
  return `[${body}]`;
}

export function serializeRows(
  rows: CellValue[][],
  format: CopyFormat,
  options: SerializeRowsOptions = {},
): string {
  switch (format) {
    case "tsv":
      return toTSV(rows, options);
    case "csv":
      return toCSV(rows, options);
    case "json":
      return toJSON(rows);
  }
}

export function base64DecodedLength(base64: string): number {
  const clean = base64.replace(/\s/g, "");
  if (clean.length === 0) return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

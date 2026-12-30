import type { CellValue, ColumnMeta } from "../bindings";
import { compareCells, formatCellValue } from "./cell";

export const PROFILE_TOP_VALUES = 5;
export const PROFILE_LOW_CARDINALITY_THRESHOLD = 15;
export const PROFILE_HISTOGRAM_BUCKETS = 8;
/** Hard cap for strings retained as distinct/top-value bucket keys. */
export const PROFILE_MAX_KEY_LENGTH = 256;

const NULL_CELL: CellValue = { type: "null" };

export type ProfileValueBucket = {
  key: string;
  value: CellValue;
  label: string;
  count: number;
  /** Percentage of all loaded rows (including NULLs). */
  percent: number;
  /** False for bytes and oversized text/json values omitted from top values. */
  filterable: boolean;
};

export type ProfileHistogramBucket = {
  label: string;
  count: number;
  from: CellValue;
  to: CellValue;
};

export type ColumnProfile = {
  totalCount: number;
  nullCount: number;
  /** Percentage of total rows that are NULL (0–100). */
  nullPercent: number;
  /** Distinct non-NULL values. */
  distinctCount: number;
  nullBucket: ProfileValueBucket | null;
  topValues: ProfileValueBucket[];
  min: CellValue | null;
  max: CellValue | null;
  numeric: {
    kind: "i64" | "f64";
    min: CellValue;
    max: CellValue;
    histogram: ProfileHistogramBucket[];
  } | null;
  /** Non-NULL values skipped from top-value candidates (bytes or oversized strings). */
  skippedTopValueCount: number;
};

export type LocalFilter = {
  columnIndex: number;
  columnName: string;
  value: CellValue;
};

type InternalBucket = {
  key: string;
  value: CellValue | null;
  label: string;
  count: number;
  filterable: boolean;
};

export type ColumnProfileCache = {
  version: number | string | null;
  entries: Map<number, ColumnProfile>;
};

function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function stringBucketKey(
  type: "text" | "json" | "bytes",
  value: string,
): { key: string; oversized: boolean } {
  if (value.length <= PROFILE_MAX_KEY_LENGTH) {
    return { key: `${type}:${value}`, oversized: false };
  }
  return {
    key: `${type}:long:${value.length}:${hashString(value)}`,
    oversized: true,
  };
}

function f64Key(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  if (Object.is(value, -0)) return "-0";
  return String(value);
}

function cellBucketKey(cell: CellValue): {
  key: string;
  filterable: boolean;
  oversized: boolean;
} {
  switch (cell.type) {
    case "null":
      return { key: "null", filterable: true, oversized: false };
    case "bool":
      return {
        key: `bool:${cell.value ? "1" : "0"}`,
        filterable: true,
        oversized: false,
      };
    case "i64":
      return { key: `i64:${cell.value}`, filterable: true, oversized: false };
    case "f64":
      return { key: `f64:${f64Key(cell.value)}`, filterable: true, oversized: false };
    case "text": {
      const capped = stringBucketKey("text", cell.value);
      return {
        key: capped.key,
        filterable: !capped.oversized,
        oversized: capped.oversized,
      };
    }
    case "json": {
      const capped = stringBucketKey("json", cell.value);
      return {
        key: capped.key,
        filterable: !capped.oversized,
        oversized: capped.oversized,
      };
    }
    case "bytes": {
      const capped = stringBucketKey("bytes", cell.value);
      return {
        key: capped.key,
        // Binary payloads are never offered as clickable top values.
        filterable: false,
        oversized: capped.oversized,
      };
    }
  }
}

function truncateLabel(value: string, maxLength = 80): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function bucketLabel(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "NULL";
    case "bool":
      return cell.value ? "true" : "false";
    case "i64":
      return cell.value;
    case "f64":
      return formatCellValue(cell);
    case "text":
      return cell.value === "" ? '""' : truncateLabel(cell.value);
    case "json":
      return truncateLabel(cell.value);
    case "bytes":
      return "<binary>";
  }
}

const NUMERIC_TYPE_NAMES = new Set([
  "int",
  "int2",
  "int4",
  "int8",
  "integer",
  "bigint",
  "smallint",
  "serial",
  "smallserial",
  "bigserial",
  "numeric",
  "decimal",
  "real",
  "float",
  "float4",
  "float8",
  "double",
  "double precision",
  "money",
]);

const BYTES_TYPE_NAMES = new Set(["bytea", "blob", "binary", "varbinary"]);

function normalizedTypeName(column: ColumnMeta): string {
  return column.typeName.trim().toLowerCase().replace(/\(.*$/, "").trim();
}

function isNumericTypeName(typeName: string): boolean {
  return NUMERIC_TYPE_NAMES.has(typeName);
}

function isBytesTypeName(typeName: string): boolean {
  return BYTES_TYPE_NAMES.has(typeName);
}

/**
 * Text, bool, JSON, and enum/custom types always get frequency candidates;
 * numeric columns only get top values when they turn out to be low-cardinality.
 */
function columnAllowsTopValues(column: ColumnMeta): boolean {
  const typeName = normalizedTypeName(column);
  if (isBytesTypeName(typeName) || isNumericTypeName(typeName)) return false;
  return true;
}

function percentOf(count: number, total: number): number {
  return total > 0 ? (count / total) * 100 : 0;
}

function selectTopBuckets(
  buckets: Map<string, InternalBucket>,
): ProfileValueBucket[] {
  if (buckets.size === 0) return [];
  const top: InternalBucket[] = [];
  for (const bucket of buckets.values()) {
    if (!bucket.filterable || bucket.value === null) continue;
    if (top.length < PROFILE_TOP_VALUES) {
      top.push(bucket);
      top.sort(compareBuckets);
      continue;
    }
    if (compareBuckets(bucket, top[top.length - 1]) < 0) {
      top[top.length - 1] = bucket;
      top.sort(compareBuckets);
    }
  }
  return top
    .slice(0, PROFILE_TOP_VALUES)
    .map((bucket) => ({
      key: bucket.key,
      value: bucket.value as CellValue,
      label: bucket.label,
      count: bucket.count,
      percent: 0,
      filterable: bucket.filterable,
    }));
}

function compareBuckets(a: InternalBucket, b: InternalBucket): number {
  if (a.count !== b.count) return b.count - a.count;
  if (a.label < b.label) return -1;
  if (a.label > b.label) return 1;
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

function ceilDiv(value: bigint, divisor: bigint): bigint {
  if (value === 0n) return 0n;
  return (value + divisor - 1n) / divisor;
}

function buildI64Histogram(
  totalCount: number,
  cellAt: (index: number) => CellValue,
  min: bigint,
  max: bigint,
): ProfileHistogramBucket[] {
  const span = max - min + 1n;
  const bucketCount =
    span < BigInt(PROFILE_HISTOGRAM_BUCKETS)
      ? Number(span)
      : PROFILE_HISTOGRAM_BUCKETS;
  const counts = new Array<number>(bucketCount).fill(0);
  const divisor = BigInt(bucketCount);
  for (let index = 0; index < totalCount; index += 1) {
    const cell = cellAt(index);
    if (cell.type !== "i64") continue;
    let value: bigint;
    try {
      value = BigInt(cell.value);
    } catch {
      continue;
    }
    if (value < min || value > max) continue;
    const bucketIndex = Number(((value - min) * divisor) / span);
    counts[Math.max(0, Math.min(bucketCount - 1, bucketIndex))] += 1;
  }
  const histogram: ProfileHistogramBucket[] = [];
  for (let bucketIndex = 0; bucketIndex < bucketCount; bucketIndex += 1) {
    const startOffset = ceilDiv(span * BigInt(bucketIndex), divisor);
    const endOffset = ceilDiv(span * BigInt(bucketIndex + 1), divisor) - 1n;
    const from = min + startOffset;
    const clampedEndOffset = endOffset < startOffset ? startOffset : endOffset;
    const to = min + clampedEndOffset;
    histogram.push({
      label: from === to ? from.toString() : `${from.toString()} – ${to.toString()}`,
      count: counts[bucketIndex] ?? 0,
      from: { type: "i64", value: from.toString() },
      to: { type: "i64", value: to.toString() },
    });
  }
  return histogram;
}

function numericCellNumber(cell: CellValue): number | null {
  if (cell.type === "f64") {
    return Number.isFinite(cell.value) ? cell.value : null;
  }
  if (cell.type === "i64") {
    try {
      const parsed = BigInt(cell.value);
      const converted = Number(parsed);
      return Number.isFinite(converted) ? converted : null;
    } catch {
      return null;
    }
  }
  return null;
}

function buildF64Histogram(
  totalCount: number,
  cellAt: (index: number) => CellValue,
  min: number,
  max: number,
): ProfileHistogramBucket[] {
  if (min === max) {
    let count = 0;
    for (let index = 0; index < totalCount; index += 1) {
      const number = numericCellNumber(cellAt(index));
      if (number === min) count += 1;
    }
    const cell: CellValue = { type: "f64", value: min };
    return [
      {
        label: formatCellValue(cell),
        count,
        from: cell,
        to: cell,
      },
    ];
  }
  const bucketCount = PROFILE_HISTOGRAM_BUCKETS;
  const counts = new Array<number>(bucketCount).fill(0);
  for (let index = 0; index < totalCount; index += 1) {
    const number = numericCellNumber(cellAt(index));
    if (number === null) continue;
    const ratio = (number - min) / (max - min);
    const bucketIndex = Math.floor(ratio * bucketCount);
    counts[Math.max(0, Math.min(bucketCount - 1, bucketIndex))] += 1;
  }
  const histogram: ProfileHistogramBucket[] = [];
  for (let bucketIndex = 0; bucketIndex < bucketCount; bucketIndex += 1) {
    const fromValue =
      bucketIndex === 0
        ? min
        : min + ((max - min) * bucketIndex) / bucketCount;
    const toValue =
      bucketIndex === bucketCount - 1
        ? max
        : min + ((max - min) * (bucketIndex + 1)) / bucketCount;
    const from: CellValue = { type: "f64", value: fromValue };
    const to: CellValue = { type: "f64", value: toValue };
    const fromLabel = formatCellValue(from);
    const toLabel = formatCellValue(to);
    histogram.push({
      label: fromLabel === toLabel ? fromLabel : `${fromLabel} – ${toLabel}`,
      count: counts[bucketIndex] ?? 0,
      from,
      to,
    });
  }
  return histogram;
}

function buildProfile(
  column: ColumnMeta,
  totalCount: number,
  cellAt: (index: number) => CellValue,
): ColumnProfile {
  const buckets = new Map<string, InternalBucket>();
  let nullCount = 0;
  let skippedTopValueCount = 0;
  let min: CellValue | null = null;
  let max: CellValue | null = null;
  let numericCount = 0;
  let numericMinCell: CellValue | null = null;
  let numericMaxCell: CellValue | null = null;
  let numericMinNumber = Infinity;
  let numericMaxNumber = -Infinity;
  let hasF64 = false;
  let hasI64 = false;
  let i64Min: bigint | null = null;
  let i64Max: bigint | null = null;

  for (let index = 0; index < totalCount; index += 1) {
    const cell = cellAt(index) ?? NULL_CELL;
    if (cell.type === "null") {
      nullCount += 1;
      continue;
    }
    if (min === null || compareCells(cell, min) < 0) min = cell;
    if (max === null || compareCells(cell, max) > 0) max = cell;

    if (cell.type === "i64" || cell.type === "f64") {
      numericCount += 1;
      if (
        numericMinCell === null ||
        compareCells(cell, numericMinCell) < 0
      ) {
        numericMinCell = cell;
      }
      if (
        numericMaxCell === null ||
        compareCells(cell, numericMaxCell) > 0
      ) {
        numericMaxCell = cell;
      }
      const numericNumber = numericCellNumber(cell);
      if (numericNumber !== null) {
        if (numericNumber < numericMinNumber) numericMinNumber = numericNumber;
        if (numericNumber > numericMaxNumber) numericMaxNumber = numericNumber;
      }
      if (cell.type === "i64") {
        hasI64 = true;
        try {
          const parsed = BigInt(cell.value);
          if (i64Min === null || parsed < i64Min) i64Min = parsed;
          if (i64Max === null || parsed > i64Max) i64Max = parsed;
        } catch {
          // Non-canonical i64 strings still participate via compareCells.
        }
      } else {
        hasF64 = true;
      }
    }

    const { key, filterable } = cellBucketKey(cell);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        value: filterable ? cell : null,
        label: filterable ? bucketLabel(cell) : "<large / binary>",
        count: 0,
        filterable,
      };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (!filterable) skippedTopValueCount += 1;
  }

  const distinctCount = buckets.size;
  const nullBucket: ProfileValueBucket | null =
    nullCount > 0
      ? {
          key: "null",
          value: { type: "null" },
          label: "NULL",
          count: nullCount,
          percent: percentOf(nullCount, totalCount),
          filterable: true,
        }
      : null;

  const allowTopValues =
    columnAllowsTopValues(column) ||
    distinctCount <= PROFILE_LOW_CARDINALITY_THRESHOLD;
  const topValues = allowTopValues
    ? selectTopBuckets(buckets).map((bucket) => ({
        ...bucket,
        percent: percentOf(bucket.count, totalCount),
      }))
    : [];

  let numeric: ColumnProfile["numeric"] = null;
  if (numericCount > 0 && numericMinCell !== null && numericMaxCell !== null) {
    if (!hasF64 && hasI64 && i64Min !== null && i64Max !== null) {
      numeric = {
        kind: "i64",
        min: { type: "i64", value: i64Min.toString() },
        max: { type: "i64", value: i64Max.toString() },
        histogram: buildI64Histogram(totalCount, cellAt, i64Min, i64Max),
      };
    } else if (
      Number.isFinite(numericMinNumber) &&
      Number.isFinite(numericMaxNumber)
    ) {
      numeric = {
        kind: "f64",
        min: numericMinCell,
        max: numericMaxCell,
        histogram: buildF64Histogram(
          totalCount,
          cellAt,
          numericMinNumber,
          numericMaxNumber,
        ),
      };
    }
  }

  return {
    totalCount,
    nullCount,
    nullPercent: percentOf(nullCount, totalCount),
    distinctCount,
    nullBucket,
    topValues,
    min,
    max,
    numeric,
    skippedTopValueCount,
  };
}

/** Profile a single result column from loaded rows (pure, synchronous). */
export function profileColumn(
  column: ColumnMeta,
  rows: CellValue[][],
  columnIndex = 0,
): ColumnProfile {
  return buildProfile(column, rows.length, (index) => {
    const row = rows[index];
    return row?.[columnIndex] ?? NULL_CELL;
  });
}

/** Profile a pre-extracted array of cells (used by virtual columns). */
export function profileCellArray(
  column: ColumnMeta,
  cells: CellValue[],
): ColumnProfile {
  return buildProfile(column, cells.length, (index) => cells[index] ?? NULL_CELL);
}

export function createColumnProfileCache(): ColumnProfileCache {
  return { version: null, entries: new Map<number, ColumnProfile>() };
}

/**
 * Cache profiles per `(resultVersion, columnIndex)`. The cache is cleared as
 * soon as the result version changes (new query, new batch, new columns).
 */
export function getCachedColumnProfile(
  cache: ColumnProfileCache,
  resultVersion: number | string,
  columnIndex: number,
  compute: () => ColumnProfile,
): ColumnProfile {
  if (cache.version !== resultVersion) {
    cache.version = resultVersion;
    cache.entries.clear();
  }
  const cached = cache.entries.get(columnIndex);
  if (cached !== undefined) return cached;
  const profile = compute();
  cache.entries.set(columnIndex, profile);
  return profile;
}

export function filterValuesEqual(a: CellValue, b: CellValue): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "null":
      return true;
    case "bool":
      return a.value === (b as Extract<CellValue, { type: "bool" }>).value;
    case "i64":
      return a.value === (b as Extract<CellValue, { type: "i64" }>).value;
    case "f64":
      return a.value === (b as Extract<CellValue, { type: "f64" }>).value;
    case "text":
      return a.value === (b as Extract<CellValue, { type: "text" }>).value;
    case "json":
      return a.value === (b as Extract<CellValue, { type: "json" }>).value;
    case "bytes":
      return a.value === (b as Extract<CellValue, { type: "bytes" }>).value;
  }
}

export function matchesLocalFilters(
  row: CellValue[],
  filters: readonly LocalFilter[],
): boolean {
  for (const filter of filters) {
    const cell = row[filter.columnIndex] ?? NULL_CELL;
    if (!filterValuesEqual(cell, filter.value)) return false;
  }
  return true;
}

/** Returns ascending original row indices matching all local filters (AND). */
export function filterRowIndices(
  rows: CellValue[][],
  filters: readonly LocalFilter[],
): number[] {
  const indices: number[] = [];
  if (filters.length === 0) {
    for (let index = 0; index < rows.length; index += 1) indices.push(index);
    return indices;
  }
  for (let index = 0; index < rows.length; index += 1) {
    if (matchesLocalFilters(rows[index], filters)) indices.push(index);
  }
  return indices;
}

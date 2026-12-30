import type { ColumnMapping, ColumnMeta, ExportFormat } from "../bindings";

/** Infers a supported import format from a chosen file path's extension. */
export function inferImportFormat(path: string): ExportFormat | null {
  const normalized = path.toLowerCase();
  if (normalized.endsWith(".csv")) return "csv";
  if (normalized.endsWith(".jsonl") || normalized.endsWith(".ndjson")) {
    return "jsonl";
  }
  if (normalized.endsWith(".json")) return "json";
  return null;
}

export function importFileBasename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

/**
 * Auto-maps source columns/keys to target columns by case-insensitive name,
 * matching each target column at most once. Unmatched or duplicate-named
 * source fields are skipped (`null`).
 */
export function autoMapColumns(
  sourceColumns: string[],
  targetColumns: Array<Pick<ColumnMeta, "name">>,
): Record<number, string | null> {
  const used = new Set<string>();
  const mapping: Record<number, string | null> = {};
  for (let sourceIndex = 0; sourceIndex < sourceColumns.length; sourceIndex += 1) {
    const sourceName = sourceColumns[sourceIndex].trim().toLowerCase();
    const match = targetColumns.find(
      (column) =>
        !used.has(column.name) &&
        column.name.trim().toLowerCase() === sourceName,
    );
    if (match) {
      mapping[sourceIndex] = match.name;
      used.add(match.name);
    } else {
      mapping[sourceIndex] = null;
    }
  }
  return mapping;
}

export function buildColumnMappings(
  sourceColumns: string[],
  mapping: Record<number, string | null | undefined>,
): ColumnMapping[] {
  return sourceColumns.map((sourceName, sourceIndex) => ({
    sourceIndex,
    sourceName,
    targetColumn: mapping[sourceIndex] ?? null,
  }));
}

export type MappedPreviewColumn = {
  sourceIndex: number;
  sourceName: string;
  targetColumn: string;
  targetType: string | null;
};

export function mappedPreviewColumns(
  sourceColumns: string[],
  mapping: Record<number, string | null | undefined>,
  targetColumns: ColumnMeta[],
): MappedPreviewColumn[] {
  const targetTypes = new Map(
    targetColumns.map((column) => [column.name, column.typeName]),
  );
  const columns: MappedPreviewColumn[] = [];
  for (let sourceIndex = 0; sourceIndex < sourceColumns.length; sourceIndex += 1) {
    const targetColumn = mapping[sourceIndex] ?? null;
    if (!targetColumn) continue;
    columns.push({
      sourceIndex,
      sourceName: sourceColumns[sourceIndex],
      targetColumn,
      targetType: targetTypes.get(targetColumn) ?? null,
    });
  }
  return columns;
}

export function mappedPreviewRows(
  previewRows: Array<Array<string | null>>,
  columns: MappedPreviewColumn[],
): Array<Array<string | null>> {
  return previewRows.map((row) =>
    columns.map((column) => row[column.sourceIndex] ?? null),
  );
}

/**
 * Server-side `COPY FROM STDIN` is available for PostgreSQL CSV imports when
 * errors roll back the whole transaction. Skip mode requires savepoint-based
 * parameterized INSERTs.
 */
export function canUseFastCopy(
  driver: "postgres" | "sqlite",
  format: ExportFormat,
  onError: "rollback" | "skip",
): boolean {
  return driver === "postgres" && format === "csv" && onError === "rollback";
}

import type {
  BatchUpdateRequest,
  CellValue,
  ColumnMeta,
  DbDriver,
  QueryBatch,
  RowDelete,
  RowInsert,
  RowUpdate,
  UpdateAssignment,
} from "../bindings";
import type { StagedEdit, StagedInsertRow } from "../types/ui";
import { formatCellValue } from "./cell";
import { quoteIdentifier } from "./sql";

export type CellEditorKind =
  | "bool"
  | "integer"
  | "number"
  | "decimal"
  | "text"
  | "json"
  | "bytes";

export function cellValuesEqual(a: CellValue, b: CellValue): boolean {
  if (a.type === "null" && b.type === "null") return true;
  if (a.type === "bool" && b.type === "bool") return a.value === b.value;
  if (a.type === "i64" && b.type === "i64") return a.value === b.value;
  if (a.type === "f64" && b.type === "f64") return a.value === b.value;
  if (a.type === "text" && b.type === "text") return a.value === b.value;
  if (a.type === "json" && b.type === "json") return a.value === b.value;
  if (a.type === "bytes" && b.type === "bytes") return a.value === b.value;
  return false;
}

export function editKey(rowIndex: number, columnIndex: number): string {
  return `${rowIndex}:${columnIndex}`;
}

export function parseEditKey(key: string): { rowIndex: number; columnIndex: number } | null {
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const rowIndex = Number(key.slice(0, separator));
  const columnIndex = Number(key.slice(separator + 1));
  if (!Number.isInteger(rowIndex) || !Number.isInteger(columnIndex)) return null;
  if (rowIndex < 0 || columnIndex < 0) return null;
  return { rowIndex, columnIndex };
}

/**
 * Adds or updates a staged edit. Staging the original committed value again
 * removes the edit entirely (reverted to unchanged).
 */
export function stageEditInMap(
  edits: Record<string, StagedEdit>,
  rowIndex: number,
  columnIndex: number,
  original: CellValue,
  value: CellValue,
): Record<string, StagedEdit> {
  const key = editKey(rowIndex, columnIndex);
  if (cellValuesEqual(original, value)) {
    if (!(key in edits)) return edits;
    const next = { ...edits };
    delete next[key];
    return next;
  }
  return {
    ...edits,
    [key]: { rowIndex, columnIndex, original, value },
  };
}

export function revertEditInMap(
  edits: Record<string, StagedEdit>,
  rowIndex: number,
  columnIndex: number,
): Record<string, StagedEdit> {
  const key = editKey(rowIndex, columnIndex);
  if (!(key in edits)) return edits;
  const next = { ...edits };
  delete next[key];
  return next;
}

export function revertRowInMap(
  edits: Record<string, StagedEdit>,
  rowIndex: number,
): Record<string, StagedEdit> {
  let changed = false;
  const next: Record<string, StagedEdit> = {};
  for (const [key, edit] of Object.entries(edits)) {
    if (edit.rowIndex === rowIndex) {
      changed = true;
    } else {
      next[key] = edit;
    }
  }
  return changed ? next : edits;
}

export type StagedChanges = {
  edits: Record<string, StagedEdit>;
  stagedInserts: StagedInsertRow[];
  stagedDeletes: number[];
};

export function hasStagedChanges(
  changes: Pick<StagedChanges, "edits" | "stagedInserts" | "stagedDeletes">,
): boolean {
  return (
    Object.keys(changes.edits).length > 0 ||
    changes.stagedInserts.length > 0 ||
    changes.stagedDeletes.length > 0
  );
}

export function countStagedChanges(changes: StagedChanges): {
  insertCount: number;
  updateCount: number;
  deleteCount: number;
} {
  const deleted = new Set(changes.stagedDeletes);
  const updatedRows = new Set<number>();
  for (const edit of Object.values(changes.edits)) {
    if (!deleted.has(edit.rowIndex)) updatedRows.add(edit.rowIndex);
  }
  return {
    insertCount: changes.stagedInserts.length,
    updateCount: updatedRows.size,
    deleteCount: deleted.size,
  };
}

/** Builds a draft row for Duplicate Row: copy non-PK values, leave PKs DEFAULT. */
export function buildDuplicateRowValues(
  sourceRow: ReadonlyArray<CellValue>,
  columnCount: number,
  pkResultIndices: Iterable<number>,
): Array<CellValue | null> {
  const pkIndices = new Set(pkResultIndices);
  const values: Array<CellValue | null> = new Array<CellValue | null>(columnCount);
  for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
    if (pkIndices.has(columnIndex)) {
      values[columnIndex] = null;
    } else {
      values[columnIndex] = sourceRow[columnIndex] ?? { type: "null" };
    }
  }
  return values;
}

/** Applies committed staged values to the local batch rows and returns new batches. */
export function applyEditsToBatches(
  batches: QueryBatch[],
  edits: Record<string, StagedEdit>,
): QueryBatch[] {
  const entries = Object.values(edits);
  if (entries.length === 0) return batches;

  const byRow = new Map<number, StagedEdit[]>();
  for (const edit of entries) {
    const row = byRow.get(edit.rowIndex);
    if (row) {
      row.push(edit);
    } else {
      byRow.set(edit.rowIndex, [edit]);
    }
  }

  let globalRow = 0;
  let anyChanged = false;
  const nextBatches = batches.map((batch) => {
    const batchStart = globalRow;
    globalRow += batch.rows.length;
    let batchChanged = false;
    const rows = batch.rows.map((row, rowOffset) => {
      const originalRow = batchStart + rowOffset;
      const rowEdits = byRow.get(originalRow);
      if (!rowEdits || rowEdits.length === 0) return row;
      const nextRow = row.slice();
      for (const edit of rowEdits) {
        if (edit.columnIndex >= 0 && edit.columnIndex < nextRow.length) {
          nextRow[edit.columnIndex] = edit.value;
          batchChanged = true;
        }
      }
      return batchChanged ? nextRow : row;
    });
    if (!batchChanged) return batch;
    anyChanged = true;
    return { ...batch, rows };
  });
  return anyChanged ? nextBatches : batches;
}

function normalizeTypeName(typeName: string): string {
  return typeName.trim().toLowerCase();
}

const BOOL_TYPES = /^(bool|boolean)$/;
const INTEGER_TYPES =
  /^(int|int2|int4|int8|integer|smallint|bigint|tinyint|mediumint|smallserial|serial|bigserial|oid|unsigned big int)$/;
const NUMBER_TYPES = /^(float|float4|float8|real|double|double precision)$/;
const NUMERIC_TYPES = /^(numeric|decimal)\b/;
const JSON_TYPES = /^jsonb?$/;
const BYTES_TYPES = /^(bytea|blob|binary|varbinary)\b/;

function matchesIntegerType(typeName: string): boolean {
  if (INTEGER_TYPES.test(typeName)) return true;
  return /^int(?:eger)?\s*\(/.test(typeName) || /^int\d+$/.test(typeName);
}

function matchesNumberType(typeName: string): boolean {
  if (NUMBER_TYPES.test(typeName)) return true;
  return /^(float|real|double)\b/.test(typeName);
}

function matchesNumericType(typeName: string): boolean {
  return NUMERIC_TYPES.test(typeName) || /^(numeric|decimal)\s*\(/.test(typeName);
}

function matchesJsonType(typeName: string): boolean {
  return JSON_TYPES.test(typeName) || /^jsonb?\s*\(/.test(typeName) || typeName.startsWith("json");
}

function matchesBytesType(typeName: string): boolean {
  return BYTES_TYPES.test(typeName) || /^(blob|binary|varbinary)\b/.test(typeName);
}

/**
 * Chooses the inline editor type. Non-null cells are driven by their actual
 * storage/tagged `CellValue`; NULL cells fall back to the declared column type.
 */
export function cellEditorKind(
  cell: CellValue | undefined,
  column: ColumnMeta | null | undefined,
): CellEditorKind {
  if (cell && cell.type !== "null") {
    switch (cell.type) {
      case "bool":
        return "bool";
      case "i64":
        return "integer";
      case "f64":
        return "number";
      case "json":
        return "json";
      case "bytes":
        return "bytes";
      case "text": {
        const typeName = normalizeTypeName(column?.typeName ?? "");
        if (matchesNumericType(typeName)) return "decimal";
        return "text";
      }
    }
  }

  const typeName = normalizeTypeName(column?.typeName ?? "");
  if (matchesBytesType(typeName)) return "bytes";
  if (matchesJsonType(typeName)) return "json";
  if (BOOL_TYPES.test(typeName)) return "bool";
  if (matchesIntegerType(typeName)) return "integer";
  if (matchesNumberType(typeName)) return "number";
  if (matchesNumericType(typeName)) return "decimal";
  return "text";
}

export function defaultEditorCell(kind: CellEditorKind): CellValue {
  switch (kind) {
    case "bool":
      return { type: "bool", value: false };
    case "integer":
      return { type: "i64", value: "0" };
    case "number":
      return { type: "f64", value: 0 };
    case "decimal":
      return { type: "text", value: "0" };
    case "json":
      return { type: "json", value: "null" };
    case "text":
      return { type: "text", value: "" };
    case "bytes":
      return { type: "bytes", value: "" };
  }
}

/** Text shown inside an inline editor for a non-NULL cell. */
export function editorTextForCell(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "";
    case "bool":
      return cell.value ? "true" : "false";
    case "i64":
    case "text":
    case "json":
    case "bytes":
      return cell.value;
    case "f64":
      return formatCellValue(cell);
  }
}

export type ParsedEditorValue =
  | { ok: true; value: CellValue }
  | { ok: false; error: string };

/**
 * Converts inline-editor input into a precision-safe `CellValue`.
 * Integer and decimal values never pass through JS `Number()`.
 */
export function parseEditorValue(
  kind: CellEditorKind,
  isNull: boolean,
  textValue: string,
  boolValue: boolean,
): ParsedEditorValue {
  if (isNull) {
    return { ok: true, value: { type: "null" } };
  }
  switch (kind) {
    case "bool":
      return { ok: true, value: { type: "bool", value: boolValue } };
    case "integer": {
      const trimmed = textValue.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return { ok: false, error: "Enter a whole number." };
      }
      let parsed: bigint;
      try {
        parsed = BigInt(trimmed);
      } catch {
        return { ok: false, error: "Enter a whole number." };
      }
      if (parsed < -9223372036854775808n || parsed > 9223372036854775807n) {
        return { ok: false, error: "Value is outside the signed 64-bit integer range." };
      }
      return { ok: true, value: { type: "i64", value: parsed.toString() } };
    }
    case "number": {
      const trimmed = textValue.trim();
      if (trimmed === "") {
        return { ok: false, error: "Enter a finite number." };
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        return { ok: false, error: "Enter a finite number." };
      }
      return { ok: true, value: { type: "f64", value: parsed } };
    }
    case "decimal": {
      const trimmed = textValue.trim();
      const decimalPattern =
        /^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/;
      const specialPattern = /^(?:nan|[+-]?infinity)$/i;
      if (trimmed === "" || (!decimalPattern.test(trimmed) && !specialPattern.test(trimmed))) {
        return { ok: false, error: "Enter an exact decimal number." };
      }
      return { ok: true, value: { type: "text", value: trimmed } };
    }
    case "json": {
      if (textValue.trim() === "") {
        return { ok: false, error: "Enter JSON text." };
      }
      try {
        JSON.parse(textValue);
      } catch {
        return { ok: false, error: "Invalid JSON." };
      }
      // Keep the raw JSON text; never round-trip through parsed JS numbers.
      return { ok: true, value: { type: "json", value: textValue } };
    }
    case "text":
      return { ok: true, value: { type: "text", value: textValue } };
    case "bytes":
      return { ok: false, error: "Binary values are read-only in this version." };
  }
}

export type UpdateTarget = {
  schema: string | null;
  table: string;
  sourceColumns: string[];
  pkColumns: string[];
  pkResultIndices: number[];
};

export type BatchStatementKind = "insert" | "update" | "delete";
export type BatchParamRole = "value" | "pk" | "insert";

export type UpdateParamPreview = {
  placeholder: string;
  column: string;
  role: BatchParamRole;
  value: CellValue;
};

export type UpdateStatementPreview = {
  kind: BatchStatementKind;
  rowIndex: number;
  sql: string;
  params: UpdateParamPreview[];
};

export type UpdatePlan = {
  request: BatchUpdateRequest;
  statements: UpdateStatementPreview[];
  /** Number of staged cell assignments in UPDATE statements. */
  assignmentCount: number;
  insertCount: number;
  updateCount: number;
  deleteCount: number;
};

export type BuildUpdatePlanResult =
  | { ok: true; plan: UpdatePlan }
  | { ok: false; reason: string };

function placeholderFor(driver: DbDriver, index: number): string {
  return driver === "postgres" ? `$${index}` : `?${index}`;
}

function qualifiedTableLabel(target: UpdateTarget): string {
  return target.schema !== null
    ? `${quoteIdentifier(target.schema)}.${quoteIdentifier(target.table)}`
    : quoteIdentifier(target.table);
}

function buildUpdateStatementPreview(
  driver: DbDriver,
  target: UpdateTarget,
  assignments: UpdateAssignment[],
  pkValues: CellValue[],
  rowIndex: number,
): UpdateStatementPreview {
  let parameterIndex = 1;
  const setClauses: string[] = [];
  const params: UpdateParamPreview[] = [];
  for (const assignment of assignments) {
    const placeholder = placeholderFor(driver, parameterIndex);
    parameterIndex += 1;
    setClauses.push(`${quoteIdentifier(assignment.column)} = ${placeholder}`);
    params.push({
      placeholder,
      column: assignment.column,
      role: "value",
      value: assignment.value,
    });
  }
  const whereClauses: string[] = [];
  target.pkColumns.forEach((column, pkIndex) => {
    const placeholder = placeholderFor(driver, parameterIndex);
    parameterIndex += 1;
    whereClauses.push(`${quoteIdentifier(column)} = ${placeholder}`);
    params.push({
      placeholder,
      column,
      role: "pk",
      value: pkValues[pkIndex] ?? { type: "null" },
    });
  });

  return {
    kind: "update",
    rowIndex,
    sql: `UPDATE ${qualifiedTableLabel(target)} SET ${setClauses.join(", ")} WHERE ${whereClauses.join(" AND ")}`,
    params,
  };
}

function buildInsertStatementPreview(
  driver: DbDriver,
  target: UpdateTarget,
  draftRow: StagedInsertRow,
  draftIndex: number,
): { statement: UpdateStatementPreview; rowInsert: RowInsert } | { error: string } {
  if (draftRow.values.length > target.sourceColumns.length) {
    return {
      error: `Draft row ${draftIndex + 1} has ${draftRow.values.length} values but the result only maps ${target.sourceColumns.length} columns.`,
    };
  }
  const values: Array<{ column: string; value: CellValue }> = [];
  const params: UpdateParamPreview[] = [];
  let parameterIndex = 1;
  for (let columnIndex = 0; columnIndex < target.sourceColumns.length; columnIndex += 1) {
    const raw = draftRow.values[columnIndex];
    // `null`/undefined means SQL DEFAULT: omit the column from the INSERT.
    if (raw === null || raw === undefined) continue;
    const column = target.sourceColumns[columnIndex];
    const placeholder = placeholderFor(driver, parameterIndex);
    parameterIndex += 1;
    values.push({ column, value: raw });
    params.push({ placeholder, column, role: "insert", value: raw });
  }
  const table = qualifiedTableLabel(target);
  let sql: string;
  if (values.length === 0) {
    sql = `INSERT INTO ${table} DEFAULT VALUES`;
  } else {
    const columnsSql = values
      .map((entry) => quoteIdentifier(entry.column))
      .join(", ");
    const placeholdersSql = values
      .map((_entry, index) => placeholderFor(driver, index + 1))
      .join(", ");
    sql = `INSERT INTO ${table} (${columnsSql}) VALUES (${placeholdersSql})`;
  }
  return {
    statement: {
      kind: "insert",
      rowIndex: draftIndex,
      sql,
      params,
    },
    rowInsert: { values },
  };
}

function buildDeleteStatementPreview(
  driver: DbDriver,
  target: UpdateTarget,
  pkValues: CellValue[],
  rowIndex: number,
): { statement: UpdateStatementPreview; rowDelete: RowDelete } {
  const params: UpdateParamPreview[] = [];
  const whereClauses: string[] = [];
  target.pkColumns.forEach((column, pkIndex) => {
    const placeholder = placeholderFor(driver, pkIndex + 1);
    whereClauses.push(`${quoteIdentifier(column)} = ${placeholder}`);
    params.push({
      placeholder,
      column,
      role: "pk",
      value: pkValues[pkIndex] ?? { type: "null" },
    });
  });
  return {
    statement: {
      kind: "delete",
      rowIndex,
      sql: `DELETE FROM ${qualifiedTableLabel(target)} WHERE ${whereClauses.join(" AND ")}`,
      params,
    },
    rowDelete: { pkValues },
  };
}

/**
 * Builds both the exact `BatchUpdateRequest` sent to Rust and the
 * statement/parameter preview shown in the modal. Statements are ordered
 * UPDATEs, INSERTs, DELETE matching backend execution order. INSERT columns
 * marked DEFAULT are omitted so database defaults/auto-increment keys apply.
 */
export function buildBatchPlan(
  connectionId: string,
  target: UpdateTarget,
  changes: StagedChanges,
  rows: CellValue[][],
  driver: DbDriver,
  databaseName: string | null = null,
): BuildUpdatePlanResult {
  if (target.pkColumns.length === 0) {
    return { ok: false, reason: "The target table has no primary key." };
  }

  const deletedSet = new Set<number>();
  for (const rowIndex of changes.stagedDeletes) {
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length) {
      return {
        ok: false,
        reason: `Staged delete references missing row ${rowIndex + 1}.`,
      };
    }
    if (deletedSet.has(rowIndex)) {
      return {
        ok: false,
        reason: `Row ${rowIndex + 1} is staged for deletion more than once.`,
      };
    }
    deletedSet.add(rowIndex);
  }

  const entries = Object.values(changes.edits)
    .filter((edit) => !deletedSet.has(edit.rowIndex))
    .sort(
      (left, right) =>
        left.rowIndex - right.rowIndex || left.columnIndex - right.columnIndex,
    );
  if (
    entries.length === 0 &&
    changes.stagedInserts.length === 0 &&
    deletedSet.size === 0
  ) {
    return { ok: false, reason: "No staged changes to commit." };
  }

  const byRow = new Map<number, StagedEdit[]>();
  for (const edit of entries) {
    if (!Number.isInteger(edit.rowIndex) || edit.rowIndex < 0 || edit.rowIndex >= rows.length) {
      return { ok: false, reason: `Staged edit references missing row ${edit.rowIndex + 1}.` };
    }
    if (
      !Number.isInteger(edit.columnIndex) ||
      edit.columnIndex < 0 ||
      edit.columnIndex >= target.sourceColumns.length
    ) {
      return {
        ok: false,
        reason: `Staged edit references invalid column index ${edit.columnIndex}.`,
      };
    }
    const existing = byRow.get(edit.rowIndex);
    if (existing) {
      existing.push(edit);
    } else {
      byRow.set(edit.rowIndex, [edit]);
    }
  }

  const statements: UpdateStatementPreview[] = [];
  const requestRows: RowUpdate[] = [];
  const requestInserts: RowInsert[] = [];
  const requestDeletes: RowDelete[] = [];
  let assignmentCount = 0;

  const rowIndexes = [...byRow.keys()].sort((left, right) => left - right);
  for (const rowIndex of rowIndexes) {
    const rowEdits = (byRow.get(rowIndex) ?? []).slice().sort(
      (left, right) => left.columnIndex - right.columnIndex,
    );
    const baseRow = rows[rowIndex];
    if (!baseRow) {
      return { ok: false, reason: `Row ${rowIndex + 1} is no longer available.` };
    }
    const assignments: UpdateAssignment[] = rowEdits.map((edit) => {
      assignmentCount += 1;
      return {
        column: target.sourceColumns[edit.columnIndex],
        value: edit.value,
      };
    });
    const pkValues: CellValue[] = target.pkResultIndices.map(
      (columnIndex) => baseRow[columnIndex] ?? { type: "null" },
    );
    statements.push(
      buildUpdateStatementPreview(driver, target, assignments, pkValues, rowIndex),
    );
    requestRows.push({ pkValues, assignments });
  }

  for (let draftIndex = 0; draftIndex < changes.stagedInserts.length; draftIndex += 1) {
    const draft = changes.stagedInserts[draftIndex];
    const built = buildInsertStatementPreview(driver, target, draft, draftIndex);
    if ("error" in built) {
      return { ok: false, reason: built.error };
    }
    statements.push(built.statement);
    requestInserts.push(built.rowInsert);
  }

  const sortedDeletes = [...deletedSet].sort((left, right) => left - right);
  for (const rowIndex of sortedDeletes) {
    const baseRow = rows[rowIndex];
    if (!baseRow) {
      return { ok: false, reason: `Row ${rowIndex + 1} is no longer available.` };
    }
    const pkValues: CellValue[] = target.pkResultIndices.map(
      (columnIndex) => baseRow[columnIndex] ?? { type: "null" },
    );
    const built = buildDeleteStatementPreview(driver, target, pkValues, rowIndex);
    statements.push(built.statement);
    requestDeletes.push(built.rowDelete);
  }

  return {
    ok: true,
    plan: {
      request: {
        connectionId,
        databaseName,
        schema: target.schema,
        table: target.table,
        pkColumns: [...target.pkColumns],
        rows: requestRows,
        inserts: requestInserts,
        deletes: requestDeletes,
      },
      statements,
      assignmentCount,
      insertCount: requestInserts.length,
      updateCount: requestRows.length,
      deleteCount: requestDeletes.length,
    },
  };
}

/** Backward-compatible wrapper for update-only staging. */
export function buildUpdatePlan(
  connectionId: string,
  target: UpdateTarget,
  edits: Record<string, StagedEdit>,
  rows: CellValue[][],
  driver: DbDriver,
  databaseName: string | null = null,
): BuildUpdatePlanResult {
  return buildBatchPlan(
    connectionId,
    target,
    { edits, stagedInserts: [], stagedDeletes: [] },
    rows,
    driver,
    databaseName,
  );
}

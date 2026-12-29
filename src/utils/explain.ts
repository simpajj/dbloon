import type { CellValue, ColumnMeta, DbDriver } from "../bindings";

export const EXPLAIN_REQUEST_EVENT = "dbloon:explain-request";

export type ExplainScanKind = "seq" | "index" | "other";

export type ExplainNode = {
  id: string;
  nodeType: string;
  relationName: string | null;
  alias: string | null;
  startupCost: number | null;
  totalCost: number | null;
  planRows: number | null;
  actualRows: number | null;
  actualTotalTime: number | null;
  loops: number | null;
  sharedHitBlocks: number | null;
  sharedReadBlocks: number | null;
  filter: string | null;
  indexName: string | null;
  children: ExplainNode[];
  /** Inclusive node time across all loops (`actualTotalTime * loops`). */
  totalTimeMs: number | null;
  /** Exclusive node time after subtracting direct children's inclusive time. */
  selfTimeMs: number | null;
  /** `selfTimeMs` as a percentage of the root node's total time. */
  selfTimePct: number | null;
  /** Inclusive node time as a percentage of the root node's total time. */
  totalTimePct: number | null;
  /** Exclusive estimated cost as a percentage of the root node's total cost. */
  selfCostPct: number | null;
  rowEstimateRatio: number | null;
  rowMismatch: boolean;
  /** True when the node exceeds the absolute and relative time thresholds. */
  slow: boolean;
  highCost: boolean;
  scanKind: ExplainScanKind;
  /** Full SQLite EXPLAIN QUERY PLAN detail, or null for PostgreSQL nodes. */
  detail: string | null;
  raw: Record<string, unknown>;
};

export type ExplainPlan = {
  driver: DbDriver;
  analyzed: boolean;
  sourceSql: string;
  explainSql: string;
  roots: ExplainNode[];
  rawText: string;
  parsed: boolean;
  parseError: string | null;
  planningTimeMs: number | null;
  executionTimeMs: number | null;
  durationMs: number | null;
  canceled: boolean;
};

export type ExplainParseResult = {
  roots: ExplainNode[];
  rawText: string;
  parsed: boolean;
  parseError: string | null;
  planningTimeMs: number | null;
  executionTimeMs: number | null;
};

export type SqliteExplainRow = {
  id: number;
  parent: number;
  detail: string;
};

export type ExplainResultInput = {
  driver: DbDriver;
  sourceSql: string;
  explainSql: string;
  analyze: boolean;
  columns: ColumnMeta[];
  rows: CellValue[][];
  durationMs?: number | null;
  canceled?: boolean;
};

/**
 * Wrap a single SQL statement in the driver-specific EXPLAIN syntax.
 * SQLite has no ANALYZE variant for EXPLAIN QUERY PLAN, so the flag is ignored.
 */
export function buildExplainSql(driver: DbDriver, sql: string, analyze: boolean): string {
  const statement = sql.trim();
  if (driver === "sqlite") {
    return `EXPLAIN QUERY PLAN ${statement}`;
  }
  return analyze
    ? `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`
    : `EXPLAIN (FORMAT JSON) ${statement}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

function classifyScan(nodeType: string, detail: string | null): ExplainScanKind {
  const type = nodeType.toLowerCase();
  if (type.includes("seq scan")) return "seq";
  if (
    type.includes("index scan") ||
    type.includes("index only scan") ||
    type.includes("bitmap index scan") ||
    type.includes("bitmap heap scan")
  ) {
    return "index";
  }
  if (detail) {
    const trimmed = detail.trim().toUpperCase();
    if (trimmed.startsWith("SCAN ") && !trimmed.startsWith("SCAN CONSTANT ROW")) {
      return "seq";
    }
    if (trimmed.startsWith("SEARCH ")) return "index";
  }
  return "other";
}

function rowMismatchRatio(planRows: number | null, actualRows: number | null): number | null {
  if (planRows === null || actualRows === null) return null;
  if (planRows <= 0 && actualRows <= 0) return 1;
  if (planRows <= 0 || actualRows <= 0) return Infinity;
  const ratio = actualRows / planRows;
  return ratio >= 1 ? ratio : 1 / ratio;
}

/** Minimum absolute time thresholds for flagging a node as slow. */
const MIN_SLOW_SELF_TIME_MS = 1;
const MIN_SLOW_ROOT_TIME_MS = 5;

function finalizeNodeTree(root: ExplainNode): void {
  const rootTime = root.totalTimeMs;
  const rootCost = root.totalCost;

  const visit = (node: ExplainNode): void => {
    if (rootTime !== null && rootTime > 0) {
      node.totalTimePct =
        node.totalTimeMs !== null ? (node.totalTimeMs / rootTime) * 100 : null;
      node.selfTimePct =
        node.selfTimeMs !== null ? (node.selfTimeMs / rootTime) * 100 : null;
    } else {
      node.totalTimePct = null;
      node.selfTimePct = null;
    }

    if (rootCost !== null && rootCost > 0 && node.totalCost !== null) {
      const childCost = node.children.reduce(
        (sum, child) => sum + (child.totalCost ?? 0),
        0,
      );
      const selfCost = Math.max(0, node.totalCost - childCost);
      node.selfCostPct = (selfCost / rootCost) * 100;
    } else {
      node.selfCostPct = null;
    }

    node.rowEstimateRatio = rowMismatchRatio(node.planRows, node.actualRows);
    node.rowMismatch = node.rowEstimateRatio !== null && node.rowEstimateRatio > 10;
    node.scanKind = classifyScan(node.nodeType, node.detail);

    const hasTiming = node.selfTimePct !== null;
    const slowByTime =
      node.selfTimePct !== null &&
      node.selfTimePct > 30 &&
      node.selfTimeMs !== null &&
      (node.selfTimeMs >= MIN_SLOW_SELF_TIME_MS ||
        (rootTime !== null && rootTime >= MIN_SLOW_ROOT_TIME_MS));
    // Cost estimates alone are too noisy for tiny analyzed queries; only use
    // them for plan-only EXPLAIN output where runtime timings are unavailable.
    const highByCost =
      !hasTiming && node.selfCostPct !== null && node.selfCostPct > 30;
    node.slow = slowByTime;
    node.highCost = slowByTime || highByCost;

    for (const child of node.children) visit(child);
  };

  visit(root);
}

function parsePostgresNode(raw: Record<string, unknown>, id: string): ExplainNode {
  const nodeType = stringOrNull(raw["Node Type"]);
  if (!nodeType) {
    throw new Error(`Plan node ${id} is missing "Node Type".`);
  }

  let children: ExplainNode[] = [];
  const plansRaw = raw["Plans"];
  if (plansRaw !== undefined && plansRaw !== null) {
    if (!Array.isArray(plansRaw)) {
      throw new Error(`Plan node ${id} has a non-array "Plans" field.`);
    }
    children = plansRaw.map((child, index) => {
      if (!isRecord(child)) {
        throw new Error(`Plan node ${id}.${index} is not an object.`);
      }
      return parsePostgresNode(child, `${id}.${index}`);
    });
  }

  const actualTotalTime = numberOrNull(raw["Actual Total Time"]);
  const loops =
    numberOrNull(raw["Actual Loops"]) ?? (actualTotalTime !== null ? 1 : null);
  const totalTimeMs =
    actualTotalTime !== null && loops !== null ? actualTotalTime * loops : null;
  const childTime = children.reduce(
    (sum, child) => sum + (child.totalTimeMs ?? 0),
    0,
  );
  const selfTimeMs =
    totalTimeMs !== null ? Math.max(0, totalTimeMs - childTime) : null;

  return {
    id,
    nodeType,
    relationName: stringOrNull(raw["Relation Name"]),
    alias: stringOrNull(raw["Alias"]),
    startupCost: numberOrNull(raw["Startup Cost"]),
    totalCost: numberOrNull(raw["Total Cost"]),
    planRows: numberOrNull(raw["Plan Rows"]),
    actualRows: numberOrNull(raw["Actual Rows"]),
    actualTotalTime,
    loops,
    sharedHitBlocks: numberOrNull(raw["Shared Hit Blocks"]),
    sharedReadBlocks: numberOrNull(raw["Shared Read Blocks"]),
    filter: stringOrNull(raw["Filter"]),
    indexName: stringOrNull(raw["Index Name"]),
    children,
    totalTimeMs,
    selfTimeMs,
    selfTimePct: null,
    totalTimePct: null,
    selfCostPct: null,
    rowEstimateRatio: null,
    rowMismatch: false,
    slow: false,
    highCost: false,
    scanKind: classifyScan(nodeType, null),
    detail: null,
    raw,
  };
}

/** Parse a PostgreSQL `EXPLAIN (FORMAT JSON)` result into a normalized tree. */
export function parsePostgresPlan(input: string | unknown): ExplainParseResult {
  const rawText = stringifyUnknown(input);
  try {
    const document = typeof input === "string" ? JSON.parse(input) : input;
    const entries = Array.isArray(document) ? document : [document];
    if (entries.length === 0) {
      throw new Error("Plan document is empty.");
    }

    const roots: ExplainNode[] = [];
    let planningTimeMs: number | null = null;
    let executionTimeMs: number | null = null;

    entries.forEach((entry, index) => {
      let planRaw: Record<string, unknown>;
      if (isRecord(entry) && isRecord(entry["Plan"])) {
        planRaw = entry["Plan"];
        const planning = numberOrNull(entry["Planning Time"]);
        if (planning !== null) planningTimeMs = planning;
        const execution = numberOrNull(entry["Execution Time"]);
        if (execution !== null) executionTimeMs = execution;
      } else if (isRecord(entry) && typeof entry["Node Type"] === "string") {
        planRaw = entry;
      } else {
        throw new Error(`Plan entry ${index} does not contain a Plan object.`);
      }
      const root = parsePostgresNode(planRaw, `pg-${index}`);
      finalizeNodeTree(root);
      roots.push(root);
    });

    return {
      roots,
      rawText,
      parsed: true,
      parseError: null,
      planningTimeMs,
      executionTimeMs,
    };
  } catch (error) {
    return {
      roots: [],
      rawText,
      parsed: false,
      parseError: error instanceof Error ? error.message : String(error),
      planningTimeMs: null,
      executionTimeMs: null,
    };
  }
}

const SQLITE_IDENT = `(?:"(?:[^"]|"")*"|\`[^\`]*\`|\\[[^\\]]*\\]|[^\\s]+)`;

function unquoteSqliteIdentifier(token: string): string {
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replace(/""/g, '"');
  }
  if (token.startsWith("`") && token.endsWith("`")) {
    return token.slice(1, -1).replace(/``/g, "`");
  }
  if (token.startsWith("[") && token.endsWith("]")) {
    return token.slice(1, -1);
  }
  return token;
}

function sqliteNodeType(detail: string): string {
  const upper = detail.trim().toUpperCase();
  if (upper.startsWith("SCAN TABLE")) return "SCAN TABLE";
  if (upper === "SCAN" || upper.startsWith("SCAN ")) return "SCAN";
  if (upper === "SEARCH" || upper.startsWith("SEARCH ")) return "SEARCH";
  if (upper.startsWith("USE TEMP B-TREE")) return "USE TEMP B-TREE";
  if (upper.startsWith("CO-ROUTINE")) return "CO-ROUTINE";
  if (upper.startsWith("MATERIALIZE")) return "MATERIALIZE";
  if (upper.startsWith("COMPOUND QUERY")) return "COMPOUND QUERY";
  const prefix = upper.split(/\s+/).slice(0, 2).join(" ");
  return prefix || "PLAN";
}

function sqliteRelationName(detail: string): string | null {
  const match = new RegExp(`\\b(?:SCAN|SEARCH)\\s+(?:TABLE\\s+)?(${SQLITE_IDENT})`, "i").exec(
    detail,
  );
  if (!match) return null;
  const token = match[1];
  const keyword = token.toUpperCase();
  if (keyword === "CONSTANT" || keyword === "SUBQUERY" || keyword === "ROW") return null;
  return unquoteSqliteIdentifier(token);
}

function sqliteAlias(detail: string): string | null {
  const match = new RegExp(`\\bAS\\s+(${SQLITE_IDENT})`, "i").exec(detail);
  return match ? unquoteSqliteIdentifier(match[1]) : null;
}

function sqliteIndexName(detail: string): string | null {
  const match = new RegExp(
    `\\bUSING(?:\\s+AUTOMATIC)?(?:\\s+COVERING)?\\s+INDEX\\s+(${SQLITE_IDENT})`,
    "i",
  ).exec(detail);
  return match ? unquoteSqliteIdentifier(match[1]) : null;
}

function createSqliteNode(row: SqliteExplainRow): ExplainNode {
  const detail = row.detail.trim();
  const nodeType = sqliteNodeType(detail);
  return {
    id: `sqlite-${row.id}`,
    nodeType,
    relationName: sqliteRelationName(detail),
    alias: sqliteAlias(detail),
    startupCost: null,
    totalCost: null,
    planRows: null,
    actualRows: null,
    actualTotalTime: null,
    loops: null,
    sharedHitBlocks: null,
    sharedReadBlocks: null,
    filter: null,
    indexName: sqliteIndexName(detail),
    children: [],
    totalTimeMs: null,
    selfTimeMs: null,
    selfTimePct: null,
    totalTimePct: null,
    selfCostPct: null,
    rowEstimateRatio: null,
    rowMismatch: false,
    slow: false,
    highCost: false,
    scanKind: classifyScan(nodeType, detail),
    detail,
    raw: { id: row.id, parent: row.parent, detail: row.detail },
  };
}

function formatSqliteRawRows(rows: SqliteExplainRow[]): string {
  if (!Array.isArray(rows)) return "";
  return rows
    .map((row) => {
      if (isRecord(row)) {
        const id = row.id === undefined || row.id === null ? "" : String(row.id);
        const parent =
          row.parent === undefined || row.parent === null ? "" : String(row.parent);
        const detail =
          row.detail === undefined || row.detail === null ? "" : String(row.detail);
        return `${id}\t${parent}\t${detail}`;
      }
      return String(row);
    })
    .join("\n");
}

/** Parse SQLite `EXPLAIN QUERY PLAN` rows (id, parent, detail) into a tree. */
export function parseSqlitePlan(rows: SqliteExplainRow[]): ExplainParseResult {
  const rawText = formatSqliteRawRows(rows);
  try {
    if (!Array.isArray(rows)) {
      throw new Error("Plan rows are not an array.");
    }
    if (rows.length === 0) {
      throw new Error("Plan returned no rows.");
    }

    const nodesById = new Map<number, ExplainNode>();
    const parentById = new Map<number, number>();
    const ordered: Array<{ row: SqliteExplainRow; node: ExplainNode }> = [];

    for (const row of rows) {
      if (
        !row ||
        !Number.isFinite(row.id) ||
        !Number.isFinite(row.parent) ||
        typeof row.detail !== "string"
      ) {
        throw new Error("Unexpected EXPLAIN QUERY PLAN row shape.");
      }
      if (nodesById.has(row.id)) {
        throw new Error(`Duplicate plan node id ${row.id}.`);
      }
      const node = createSqliteNode(row);
      nodesById.set(row.id, node);
      parentById.set(row.id, row.parent);
      ordered.push({ row, node });
    }

    const roots: ExplainNode[] = [];
    for (const { row, node } of ordered) {
      const parentId = row.parent;
      const parentNode = nodesById.get(parentId);
      let isRoot = parentId === 0 || parentNode === undefined || parentId === row.id;

      if (!isRoot) {
        let cursor: number | undefined = parentId;
        const seen = new Set<number>();
        while (cursor !== undefined && cursor !== 0) {
          if (cursor === row.id || seen.has(cursor)) {
            isRoot = true;
            break;
          }
          seen.add(cursor);
          cursor = parentById.get(cursor);
        }
      }

      if (isRoot || !parentNode) {
        roots.push(node);
      } else {
        parentNode.children.push(node);
      }
    }

    for (const root of roots) finalizeNodeTree(root);

    return {
      roots,
      rawText,
      parsed: true,
      parseError: null,
      planningTimeMs: null,
      executionTimeMs: null,
    };
  } catch (error) {
    return {
      roots: [],
      rawText,
      parsed: false,
      parseError: error instanceof Error ? error.message : String(error),
      planningTimeMs: null,
      executionTimeMs: null,
    };
  }
}

function cellToText(cell: CellValue | undefined): string {
  if (!cell || cell.type === "null") return "";
  switch (cell.type) {
    case "bool":
      return cell.value ? "true" : "false";
    case "i64":
      return cell.value;
    case "f64":
      return String(cell.value);
    case "text":
    case "json":
    case "bytes":
      return cell.value;
  }
}

function cellToInteger(cell: CellValue | undefined): number | null {
  if (!cell) return null;
  if (cell.type === "i64") {
    const value = Number(cell.value);
    return Number.isSafeInteger(value) ? value : null;
  }
  if (cell.type === "f64") {
    return Number.isSafeInteger(cell.value) ? cell.value : null;
  }
  if (cell.type === "text" && /^-?\d+$/.test(cell.value.trim())) {
    const value = Number(cell.value.trim());
    return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

function findColumnIndex(columns: ColumnMeta[], names: string[], fallback: number): number {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const index = columns.findIndex((column) =>
    wanted.has(column.name.trim().toLowerCase()),
  );
  return index >= 0 ? index : fallback;
}

function parsePostgresCells(columns: ColumnMeta[], rows: CellValue[][]): ExplainParseResult {
  if (rows.length === 0) {
    return {
      roots: [],
      rawText: "",
      parsed: false,
      parseError: "No plan rows were returned.",
      planningTimeMs: null,
      executionTimeMs: null,
    };
  }

  const planIndex = findColumnIndex(columns, ["query plan"], 0);
  const rawText = rows.map((row) => cellToText(row[planIndex])).join("\n");
  if (rows.length !== 1) {
    return {
      roots: [],
      rawText,
      parsed: false,
      parseError: "Unexpected EXPLAIN output shape.",
      planningTimeMs: null,
      executionTimeMs: null,
    };
  }

  const cell = rows[0]?.[planIndex];
  if (!cell || (cell.type !== "json" && cell.type !== "text")) {
    return {
      roots: [],
      rawText,
      parsed: false,
      parseError: "EXPLAIN output was not JSON text.",
      planningTimeMs: null,
      executionTimeMs: null,
    };
  }

  return parsePostgresPlan(cell.value);
}

function parseSqliteCells(columns: ColumnMeta[], rows: CellValue[][]): ExplainParseResult {
  const rawText = rows.map((row) => row.map((cell) => cellToText(cell)).join("\t")).join("\n");
  if (rows.length === 0) {
    return {
      roots: [],
      rawText: "",
      parsed: false,
      parseError: "No plan rows were returned.",
      planningTimeMs: null,
      executionTimeMs: null,
    };
  }

  const idIndex = findColumnIndex(columns, ["id"], 0);
  const parentIndex = findColumnIndex(columns, ["parent"], 1);
  const fallbackDetail =
    columns.length >= 4 ? 3 : columns.length > 0 ? columns.length - 1 : 3;
  const detailIndex = findColumnIndex(columns, ["detail"], fallbackDetail);

  const planRows: SqliteExplainRow[] = [];
  for (const row of rows) {
    const id = cellToInteger(row?.[idIndex]);
    const parent = cellToInteger(row?.[parentIndex]);
    const detailCell = row?.[detailIndex];
    if (id === null || parent === null || !detailCell || detailCell.type === "null") {
      return {
        roots: [],
        rawText,
        parsed: false,
        parseError: "Unexpected EXPLAIN QUERY PLAN output shape.",
        planningTimeMs: null,
        executionTimeMs: null,
      };
    }
    planRows.push({ id, parent, detail: cellToText(detailCell) });
  }

  const parsed = parseSqlitePlan(planRows);
  if (!parsed.parsed) {
    return { ...parsed, rawText: rawText || parsed.rawText };
  }
  return parsed;
}

export function parseExplainResult(input: ExplainResultInput): ExplainPlan {
  const parsed =
    input.driver === "sqlite"
      ? parseSqliteCells(input.columns, input.rows)
      : parsePostgresCells(input.columns, input.rows);

  return {
    driver: input.driver,
    analyzed: input.driver === "postgres" ? input.analyze : false,
    sourceSql: input.sourceSql,
    explainSql: input.explainSql,
    roots: parsed.roots,
    rawText: parsed.rawText,
    parsed: parsed.parsed,
    parseError: parsed.parseError,
    planningTimeMs: parsed.planningTimeMs,
    executionTimeMs: parsed.executionTimeMs,
    durationMs: input.durationMs ?? null,
    canceled: input.canceled ?? false,
  };
}

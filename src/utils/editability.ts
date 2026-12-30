import type { ColumnMeta, DbDriver, RelationInfo } from "../bindings";

type Token =
  | { type: "word"; value: string; upper: string }
  | { type: "ident"; value: string }
  | { type: "string" }
  | { type: "number" }
  | { type: "punct"; value: string };

export type SimpleSelectItem =
  | { kind: "star"; qualifier: string | null }
  | { kind: "column"; qualifier: string | null; name: string; alias: string | null };

export type SimpleSelect = {
  schema: string | null;
  table: string;
  alias: string | null;
  items: SimpleSelectItem[];
};

export type SelectAnalysis =
  | { ok: true; select: SimpleSelect }
  | { ok: false; reason: string };

export type EditabilityTarget = {
  relation: RelationInfo;
  schema: string | null;
  table: string;
  sourceColumns: string[];
  pkColumns: string[];
  pkResultIndices: number[];
  tableColumnsByIndex: ColumnMeta[];
};

export type EditabilityResult =
  | { editable: true; target: EditabilityTarget }
  | { editable: false; reason: string };

export const READ_ONLY_CONNECTION_REASON = "Connection is marked read-only";

function fail(reason: string): SelectAnalysis {
  return { ok: false, reason };
}

function notEditable(reason: string): EditabilityResult {
  return { editable: false, reason };
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    ch === "_" ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code >= 128
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57) || ch === "$";
}

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      tokens.push({ type: "string" });
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      let value = "";
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            value += quote;
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          value += sql[i];
          i += 1;
        }
      }
      tokens.push({ type: "ident", value });
      continue;
    }
    if (ch === "[") {
      i += 1;
      let value = "";
      while (i < len) {
        if (sql[i] === "]") {
          if (sql[i + 1] === "]") {
            value += "]";
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          value += sql[i];
          i += 1;
        }
      }
      tokens.push({ type: "ident", value });
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? len : end + tag.length;
        tokens.push({ type: "string" });
        continue;
      }
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentPart(sql[j])) j += 1;
      const value = sql.slice(i, j);
      tokens.push({ type: "word", value, upper: value.toUpperCase() });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9A-Za-z._]/.test(sql[j])) j += 1;
      tokens.push({ type: "number" });
      i = j;
      continue;
    }
    tokens.push({ type: "punct", value: ch });
    i += 1;
  }
  return tokens;
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token !== undefined && token.type === "punct" && token.value === value;
}

function isIdentifier(token: Token | undefined): token is Extract<Token, { type: "word" | "ident" }> {
  return token !== undefined && (token.type === "word" || token.type === "ident");
}

function normalizeIdentifier(token: Extract<Token, { type: "word" | "ident" }>): string {
  return token.type === "ident" ? token.value : token.value.toLowerCase();
}

type SelectItemParse = { ok: true; items: SimpleSelectItem[] } | { ok: false; reason: string };

function parseSelectItems(tokens: Token[]): SelectItemParse {
  if (tokens.length === 0) {
    return { ok: false, reason: "SELECT list is empty." };
  }
  const groups: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (isPunct(token, "(")) depth += 1;
    if (isPunct(token, ")")) depth -= 1;
    if (depth < 0) {
      return { ok: false, reason: "Invalid SELECT list." };
    }
    if (depth === 0 && isPunct(token, ",")) {
      if (current.length === 0) {
        return { ok: false, reason: "SELECT list contains an empty item." };
      }
      groups.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (depth !== 0) {
    return { ok: false, reason: "Invalid SELECT list." };
  }
  if (current.length === 0) {
    return { ok: false, reason: "SELECT list has a trailing comma." };
  }
  groups.push(current);

  const items: SimpleSelectItem[] = [];
  for (const group of groups) {
    const parsed = parseSelectItem(group);
    if (!parsed.ok) return parsed;
    items.push(parsed.item);
  }
  return { ok: true, items };
}

function parseSelectItem(
  tokens: Token[],
):
  | { ok: true; item: SimpleSelectItem }
  | { ok: false; reason: string } {
  for (const token of tokens) {
    if (token.type === "string" || token.type === "number") {
      return {
        ok: false,
        reason: "SELECT list contains expressions or literals that cannot be edited inline.",
      };
    }
    if (isPunct(token, "(") || isPunct(token, ")")) {
      return {
        ok: false,
        reason:
          "Subqueries, aggregates, and function expressions in the SELECT list cannot be edited inline.",
      };
    }
  }

  if (tokens.length === 1 && isPunct(tokens[0], "*")) {
    return { ok: true, item: { kind: "star", qualifier: null } };
  }

  const first = tokens[0];
  if (!isIdentifier(first)) {
    return {
      ok: false,
      reason: "SELECT list contains an expression that cannot be mapped to a table column.",
    };
  }

  const firstName = normalizeIdentifier(first);
  if (tokens.length >= 3 && isPunct(tokens[1], ".")) {
    if (isPunct(tokens[2], "*")) {
      if (tokens.length !== 3) {
        return {
          ok: false,
          reason: "SELECT list contains an expression that cannot be mapped to a table column.",
        };
      }
      return { ok: true, item: { kind: "star", qualifier: firstName } };
    }
    const columnToken = tokens[2];
    if (!isIdentifier(columnToken)) {
      return {
        ok: false,
        reason: "SELECT list contains an expression that cannot be mapped to a table column.",
      };
    }
    if (tokens.length >= 4 && isPunct(tokens[3], ".")) {
      return {
        ok: false,
        reason: "Three-part column references are not supported for inline editing.",
      };
    }
    const columnName = normalizeIdentifier(columnToken);
    const aliasParse = parseAlias(tokens, 3);
    if (!aliasParse.ok) return aliasParse;
    return {
      ok: true,
      item: {
        kind: "column",
        qualifier: firstName,
        name: columnName,
        alias: aliasParse.alias,
      },
    };
  }

  if (tokens.length >= 2 && isPunct(tokens[1], ".")) {
    return {
      ok: false,
      reason: "SELECT list contains an expression that cannot be mapped to a table column.",
    };
  }
  const aliasParse = parseAlias(tokens, 1);
  if (!aliasParse.ok) return aliasParse;
  return {
    ok: true,
    item: {
      kind: "column",
      qualifier: null,
      name: firstName,
      alias: aliasParse.alias,
    },
  };
}

function parseAlias(
  tokens: Token[],
  start: number,
):
  | { ok: true; alias: string | null }
  | { ok: false; reason: string } {
  if (start >= tokens.length) return { ok: true, alias: null };
  const token = tokens[start];
  if (token.type === "word" && token.upper === "AS") {
    const aliasToken = tokens[start + 1];
    if (!isIdentifier(aliasToken) || start + 2 !== tokens.length) {
      return {
        ok: false,
        reason: "SELECT list contains an unsupported alias expression.",
      };
    }
    return { ok: true, alias: normalizeIdentifier(aliasToken) };
  }
  if (isIdentifier(token) && start + 1 === tokens.length) {
    return { ok: true, alias: normalizeIdentifier(token) };
  }
  return {
    ok: false,
    reason: "SELECT list contains an expression that cannot be mapped to a table column.",
  };
}

const AFTER_TABLE_CLAUSES = new Set([
  "WHERE",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "FOR",
]);
const FORBIDDEN_JOIN_KEYWORDS = new Set([
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
]);

/**
 * Conservative parser that recognizes only a simple single-table SELECT
 * (no CTEs, JOINs, GROUP BY/HAVING, DISTINCT, set operations, aggregates,
 * subqueries, or target-list expressions). The returned table reference is
 * still subject to catalog metadata verification via `resolveTableEditability`.
 */
export function analyzeSelectForEditing(sql: string): SelectAnalysis {
  let tokens = tokenize(sql);
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1];
    if (isPunct(last, ";")) {
      tokens = tokens.slice(0, -1);
    } else {
      break;
    }
  }
  if (tokens.length === 0) {
    return fail("The query is empty.");
  }
  if (tokens.some((token) => isPunct(token, ";"))) {
    return fail("Only a single SELECT statement can be edited inline.");
  }
  const first = tokens[0];
  if (first.type !== "word") {
    return fail("Only single-table SELECT queries can be edited inline.");
  }
  if (first.upper === "WITH") {
    return fail("CTEs (WITH queries) cannot be edited inline.");
  }
  if (first.upper !== "SELECT") {
    return fail("Only single-table SELECT queries can be edited inline.");
  }

  let depth = 0;
  let fromIndex = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isPunct(token, "(")) {
      depth += 1;
      continue;
    }
    if (isPunct(token, ")")) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0) continue;
    if (token.type === "word") {
      if (token.upper === "FROM") {
        fromIndex = i;
        break;
      }
      if (token.upper === "DISTINCT") {
        return fail("DISTINCT queries cannot be edited inline.");
      }
      if (token.upper === "INTO") {
        return fail("SELECT INTO queries cannot be edited inline.");
      }
      if (token.upper === "UNION" || token.upper === "INTERSECT" || token.upper === "EXCEPT") {
        return fail("UNION/INTERSECT/EXCEPT queries cannot be edited inline.");
      }
    }
  }
  if (fromIndex === -1) {
    return fail("The query must select from a single table.");
  }

  const parsedItems = parseSelectItems(tokens.slice(1, fromIndex));
  if (!parsedItems.ok) return fail(parsedItems.reason);
  const items = parsedItems.items;

  const afterFrom = tokens.slice(fromIndex + 1);
  let fromDepth = 0;
  let inFromClause = true;
  for (const token of afterFrom) {
    if (isPunct(token, "(")) {
      fromDepth += 1;
      continue;
    }
    if (isPunct(token, ")")) {
      fromDepth = Math.max(0, fromDepth - 1);
      continue;
    }
    if (fromDepth !== 0 || token.type !== "word") continue;
    if (
      token.upper === "WHERE" ||
      token.upper === "ORDER" ||
      token.upper === "LIMIT" ||
      token.upper === "OFFSET" ||
      token.upper === "FETCH" ||
      token.upper === "FOR"
    ) {
      inFromClause = false;
      continue;
    }
    if (inFromClause && FORBIDDEN_JOIN_KEYWORDS.has(token.upper)) {
      return fail("Queries using JOINs cannot be edited inline.");
    }
    if (token.upper === "GROUP" || token.upper === "HAVING" || token.upper === "WINDOW") {
      return fail("Queries with GROUP BY, HAVING, or window clauses cannot be edited inline.");
    }
    if (token.upper === "DISTINCT") {
      return fail("DISTINCT queries cannot be edited inline.");
    }
    if (token.upper === "UNION" || token.upper === "INTERSECT" || token.upper === "EXCEPT") {
      return fail("UNION/INTERSECT/EXCEPT queries cannot be edited inline.");
    }
  }

  if (afterFrom.length === 0) {
    return fail("The query must select from a single table.");
  }
  const firstTableToken = afterFrom[0];
  if (!isIdentifier(firstTableToken)) {
    return fail(
      "The query must select from a single table (subqueries and table functions are not editable inline).",
    );
  }
  let schema: string | null = null;
  let table = normalizeIdentifier(firstTableToken);
  let position = 1;

  if (isPunct(afterFrom[position], ".")) {
    const secondToken = afterFrom[position + 1];
    if (!isIdentifier(secondToken)) {
      return fail("Invalid table reference in FROM clause.");
    }
    schema = table;
    table = normalizeIdentifier(secondToken);
    position += 2;
    if (isPunct(afterFrom[position], ".")) {
      return fail("Three-part table names are not supported for inline editing.");
    }
  }

  let alias: string | null = null;
  const aliasCandidate = afterFrom[position];
  if (aliasCandidate !== undefined) {
    if (isPunct(aliasCandidate, "(")) {
      return fail("Table functions and derived tables in FROM cannot be edited inline.");
    }
    if (aliasCandidate.type === "word" && aliasCandidate.upper === "AS") {
      const aliasToken = afterFrom[position + 1];
      if (!isIdentifier(aliasToken)) {
        return fail("Invalid table alias in FROM clause.");
      }
      alias = normalizeIdentifier(aliasToken);
      position += 2;
    } else if (isPunct(aliasCandidate, ",")) {
      return fail("Queries selecting from multiple tables cannot be edited inline.");
    } else if (isIdentifier(aliasCandidate)) {
      const isClauseStart =
        aliasCandidate.type === "word" &&
        (AFTER_TABLE_CLAUSES.has(aliasCandidate.upper) ||
          FORBIDDEN_JOIN_KEYWORDS.has(aliasCandidate.upper) ||
          aliasCandidate.upper === "GROUP" ||
          aliasCandidate.upper === "HAVING" ||
          aliasCandidate.upper === "WINDOW" ||
          aliasCandidate.upper === "UNION" ||
          aliasCandidate.upper === "INTERSECT" ||
          aliasCandidate.upper === "EXCEPT");
      if (!isClauseStart) {
        alias = normalizeIdentifier(aliasCandidate);
        position += 1;
      }
    }
  }

  const nextToken = afterFrom[position];
  if (nextToken !== undefined) {
    if (isPunct(nextToken, ",")) {
      return fail("Queries selecting from multiple tables cannot be edited inline.");
    }
    if (nextToken.type === "word" && nextToken.upper === "AS") {
      return fail("Unsupported FROM clause for inline editing.");
    }
    if (nextToken.type === "word" && !AFTER_TABLE_CLAUSES.has(nextToken.upper)) {
      if (FORBIDDEN_JOIN_KEYWORDS.has(nextToken.upper)) {
        return fail("Queries using JOINs cannot be edited inline.");
      }
      if (
        nextToken.upper === "GROUP" ||
        nextToken.upper === "HAVING" ||
        nextToken.upper === "WINDOW" ||
        nextToken.upper === "UNION" ||
        nextToken.upper === "INTERSECT" ||
        nextToken.upper === "EXCEPT"
      ) {
        return fail("Query clauses other than WHERE/ORDER/LIMIT are not editable inline.");
      }
      return fail("Unsupported FROM clause for inline editing (only a single table is editable).");
    }
    if (nextToken.type !== "word" && !isPunct(nextToken, "(")) {
      return fail("Unsupported FROM clause for inline editing (only a single table is editable).");
    }
    if (isPunct(nextToken, "(")) {
      return fail("Unsupported FROM clause for inline editing (only a single table is editable).");
    }
  }

  return {
    ok: true,
    select: { schema, table, alias, items },
  };
}

export type TableColumnMapping = {
  sourceColumns: string[];
  tableColumnsByIndex: ColumnMeta[];
};

export type TableColumnMappingResult =
  | ({ ok: true } & TableColumnMapping)
  | { ok: false; reason: string };

/**
 * Maps a simple SELECT's result columns by position to catalog columns in the
 * target relation. Used for inline editing and foreign-key navigation (even
 * when the relation is not editable, e.g. a view or a table without a PK).
 */
export function mapResultColumnsToTable(
  select: SimpleSelect,
  resultColumns: ColumnMeta[],
  relation: RelationInfo,
  driver: DbDriver,
): TableColumnMappingResult {
  const findColumn = (name: string): ColumnMeta | null => {
    const exact = relation.columns.find((column) => column.name === name);
    if (exact) return exact;
    if (driver === "sqlite") {
      const lower = name.toLowerCase();
      return (
        relation.columns.find((column) => column.name.toLowerCase() === lower) ?? null
      );
    }
    return null;
  };

  const expectedQualifier = select.alias ?? select.table;
  const qualifierMatches = (qualifier: string | null): boolean => {
    if (qualifier === null) return true;
    if (driver === "sqlite") {
      return qualifier.toLowerCase() === expectedQualifier.toLowerCase();
    }
    return qualifier === expectedQualifier;
  };

  const sourceColumns: string[] = [];
  const tableColumnsByIndex: ColumnMeta[] = [];
  for (const item of select.items) {
    if (!qualifierMatches(item.qualifier)) {
      return {
        ok: false,
        reason: `Table qualifier '${item.qualifier}' does not match '${expectedQualifier}'.`,
      };
    }
    if (item.kind === "star") {
      for (const column of relation.columns) {
        sourceColumns.push(column.name);
        tableColumnsByIndex.push(column);
      }
      continue;
    }
    const column = findColumn(item.name);
    if (!column) {
      return {
        ok: false,
        reason: `Column '${item.name}' was not found on table '${relation.name}'.`,
      };
    }
    sourceColumns.push(column.name);
    tableColumnsByIndex.push(column);
  }

  if (sourceColumns.length !== resultColumns.length) {
    return {
      ok: false,
      reason:
        "Result columns could not be mapped to table columns; avoid expressions or column expansion mismatches.",
    };
  }

  const seen = new Set<string>();
  for (const column of sourceColumns) {
    if (seen.has(column)) {
      return {
        ok: false,
        reason: `Result set contains duplicate source column '${column}'; each table column may appear at most once for inline editing.`,
      };
    }
    seen.add(column);
  }

  return { ok: true, sourceColumns, tableColumnsByIndex };
}

/**
 * Verifies the parsed SELECT against catalog metadata: the relation must be a
 * base table with a full primary key present in the result column mapping.
 */
export function resolveTableEditability(
  select: SimpleSelect,
  resultColumns: ColumnMeta[],
  relation: RelationInfo,
  driver: DbDriver,
  connectionReadOnly = false,
): EditabilityResult {
  if (connectionReadOnly) {
    return notEditable(READ_ONLY_CONNECTION_REASON);
  }
  if (relation.kind !== "table") {
    return notEditable(
      `'${relation.name}' is a ${relation.kind === "materializedView" ? "materialized view" : relation.kind}; only base tables can be edited inline.`,
    );
  }
  if (resultColumns.length === 0) {
    return notEditable("The query returned no columns.");
  }

  const pkColumns = relation.columns
    .filter((column) => column.primaryKey)
    .map((column) => column.name);
  if (pkColumns.length === 0) {
    return notEditable(
      `Table '${relation.name}' has no primary key, so rows cannot be uniquely identified.`,
    );
  }

  const mapping = mapResultColumnsToTable(select, resultColumns, relation, driver);
  if (!mapping.ok) {
    return notEditable(mapping.reason);
  }
  const { sourceColumns, tableColumnsByIndex } = mapping;
  const seen = new Set(sourceColumns);

  const missingPk = pkColumns.filter((column) => !seen.has(column));
  if (missingPk.length > 0) {
    return notEditable(
      `Query must include all primary key columns to edit inline (missing: ${missingPk.join(", ")}).`,
    );
  }

  const pkResultIndices = pkColumns.map((column) => sourceColumns.indexOf(column));
  return {
    editable: true,
    target: {
      relation,
      schema: relation.schema,
      table: relation.name,
      sourceColumns,
      pkColumns,
      pkResultIndices,
      tableColumnsByIndex,
    },
  };
}

/** Convenience wrapper combining SQL analysis and catalog verification. */
export function resolveEditability(
  sql: string,
  resultColumns: ColumnMeta[],
  relation: RelationInfo,
  driver: DbDriver,
  connectionReadOnly = false,
): EditabilityResult {
  if (connectionReadOnly) {
    return notEditable(READ_ONLY_CONNECTION_REASON);
  }
  const analysis = analyzeSelectForEditing(sql);
  if (!analysis.ok) {
    return notEditable(analysis.reason);
  }
  return resolveTableEditability(
    analysis.select,
    resultColumns,
    relation,
    driver,
    connectionReadOnly,
  );
}

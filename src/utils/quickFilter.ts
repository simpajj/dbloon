import { quoteIdentifier, quoteQualifiedName } from "./sql";

type SqlToken = {
  type: "word" | "ident" | "string" | "number" | "punct";
  value: string;
  upper: string;
  start: number;
  end: number;
};

type ScanResult = {
  tokens: SqlToken[];
  error: string | null;
};

type ClauseSpan = { start: number; end: number };

export type QuickFilterAnalysisSuccess = {
  ok: true;
  schema: string | null;
  table: string;
  alias: string | null;
  where: ClauseSpan | null;
  orderBy: ClauseSpan | null;
  limit: ClauseSpan | null;
  offset: ClauseSpan | null;
  /** Start offset of the first trailing clause (ORDER/LIMIT/OFFSET/FETCH/FOR), if any. */
  trailingClauseStart: number | null;
  /** Character offset where the statement content ends (before a trailing semicolon). */
  contentEnd: number;
  semicolon: boolean;
};

export type QuickFilterAnalysis =
  | QuickFilterAnalysisSuccess
  | { ok: false; reason: string };

export type QuickFilterResult =
  | {
      ok: true;
      sql: string;
      filter: string;
      schema: string | null;
      table: string;
      alias: string | null;
    }
  | { ok: false; reason: string };

export type QuickFilterTableTarget = {
  schema?: string | null;
  name: string;
  columns?: string[] | "*" | null;
  orderBy?: string | null;
  limit?: number | null;
  offset?: number | null;
};

/** DOM event used by ResultsGrid to focus the quick-filter input with `/`. */
export const QUICK_FILTER_FOCUS_EVENT = "dbloon:quick-filter-focus";

const JOIN_KEYWORDS = new Set([
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
]);
const SET_OPERATIONS = new Set(["UNION", "INTERSECT", "EXCEPT"]);
const TRAILING_CLAUSES = new Set(["ORDER", "LIMIT", "OFFSET", "FETCH", "FOR"]);
const FILTER_FORBIDDEN_KEYWORDS = new Set([
  "WHERE",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "FOR",
  "GROUP",
  "HAVING",
  "WINDOW",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "ON",
  "USING",
  "INTO",
  "SELECT",
]);

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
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

function isPunct(token: SqlToken | undefined, value: string): boolean {
  return token !== undefined && token.type === "punct" && token.value === value;
}

type IdentifierToken = SqlToken & { type: "word" | "ident" };

function isIdentifierToken(
  token: SqlToken | undefined,
): token is IdentifierToken {
  return token !== undefined && (token.type === "word" || token.type === "ident");
}

function normalizeIdentifier(token: IdentifierToken): string {
  return token.type === "ident" ? token.value : token.value.toLowerCase();
}

function scanSql(sql: string): ScanResult {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth > 0) {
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
      if (depth > 0) {
        return { tokens, error: "Unclosed block comment." };
      }
      continue;
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { tokens, error: "Unterminated string literal." };
      }
      tokens.push({ type: "string", value: "", upper: "", start, end: i });
      continue;
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i += 1;
      let value = "";
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            value += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) {
        return { tokens, error: "Unterminated quoted identifier." };
      }
      tokens.push({ type: "ident", value, upper: "", start, end: i });
      continue;
    }
    if (ch === "[") {
      const start = i;
      i += 1;
      let value = "";
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === "]") {
          if (sql[i + 1] === "]") {
            value += "]";
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += sql[i];
        i += 1;
      }
      if (!closed) {
        return { tokens, error: "Unterminated bracket-quoted identifier." };
      }
      tokens.push({ type: "ident", value, upper: "", start, end: i });
      continue;
    }
    if (ch === "$" && (i === 0 || !isIdentPart(sql[i - 1]))) {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const start = i;
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) {
          return { tokens, error: "Unterminated dollar-quoted string." };
        }
        i = close + tag.length;
        tokens.push({ type: "string", value: "", upper: "", start, end: i });
        continue;
      }
    }
    if (isIdentStart(ch)) {
      const start = i;
      let j = i + 1;
      while (j < sql.length && isIdentPart(sql[j])) j += 1;
      const value = sql.slice(i, j);
      tokens.push({
        type: "word",
        value,
        upper: value.toUpperCase(),
        start,
        end: j,
      });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      let j = i + 1;
      while (j < sql.length && /[0-9A-Za-z._]/.test(sql[j])) j += 1;
      tokens.push({ type: "number", value: sql.slice(i, j), upper: "", start, end: j });
      i = j;
      continue;
    }
    tokens.push({ type: "punct", value: ch, upper: "", start: i, end: i + 1 });
    i += 1;
  }
  return { tokens, error: null };
}

function isClauseCandidate(token: SqlToken): boolean {
  if (token.type !== "word") return false;
  const upper = token.upper;
  return (
    upper === "WHERE" ||
    TRAILING_CLAUSES.has(upper) ||
    JOIN_KEYWORDS.has(upper) ||
    SET_OPERATIONS.has(upper) ||
    upper === "GROUP" ||
    upper === "HAVING" ||
    upper === "WINDOW" ||
    upper === "ON" ||
    upper === "USING" ||
    upper === "AS" ||
    upper === "INTO" ||
    upper === "DISTINCT"
  );
}

/**
 * Conservatively analyzes whether a statement is a simple single-table SELECT
 * that can safely have its top-level WHERE clause injected or replaced.
 * Rejects CTEs, JOINs, multiple tables, GROUP BY/HAVING/WINDOW, DISTINCT,
 * set operations, derived tables, and SELECT-list subqueries.
 */
export function analyzeQuickFilterQuery(sql: string): QuickFilterAnalysis {
  const scanned = scanSql(sql);
  if (scanned.error) return fail(scanned.error);
  let tokens = scanned.tokens;
  if (tokens.length === 0) return fail("The query is empty.");

  let semicolon = false;
  let semicolonStart: number | null = null;
  while (tokens.length > 0 && isPunct(tokens[tokens.length - 1], ";")) {
    semicolon = true;
    semicolonStart = tokens[tokens.length - 1].start;
    tokens = tokens.slice(0, -1);
  }
  if (tokens.some((token) => isPunct(token, ";"))) {
    return fail("Only a single SELECT statement can be quick-filtered.");
  }
  if (tokens.length === 0) return fail("The query is empty.");

  const first = tokens[0];
  if (first.type !== "word") {
    return fail("Only simple single-table SELECT queries can be quick-filtered.");
  }
  if (first.upper === "WITH") {
    return fail("CTEs (WITH queries) cannot be quick-filtered.");
  }
  if (first.upper !== "SELECT") {
    return fail("Only simple single-table SELECT queries can be quick-filtered.");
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
      depth -= 1;
      if (depth < 0) return fail("The query has unbalanced parentheses.");
      continue;
    }
    if (depth > 0) {
      if (token.type === "word" && token.upper === "SELECT") {
        return fail("Subqueries in the SELECT list cannot be quick-filtered.");
      }
      continue;
    }
    if (token.type !== "word") continue;
    if (token.upper === "FROM") {
      fromIndex = i;
      break;
    }
    if (token.upper === "DISTINCT") {
      return fail("DISTINCT queries cannot be quick-filtered.");
    }
    if (token.upper === "INTO") {
      return fail("SELECT INTO queries cannot be quick-filtered.");
    }
    if (SET_OPERATIONS.has(token.upper)) {
      return fail("UNION/INTERSECT/EXCEPT queries cannot be quick-filtered.");
    }
  }
  if (fromIndex === -1) {
    return fail("The query must select from a single table.");
  }
  if (depth !== 0) {
    return fail("The query has unbalanced parentheses.");
  }

  let pos = fromIndex + 1;
  const tableToken = tokens[pos];
  if (!tableToken) {
    return fail("The query must select from a single table.");
  }
  if (isPunct(tableToken, "(")) {
    return fail("Derived tables and subqueries in FROM cannot be quick-filtered.");
  }
  if (!isIdentifierToken(tableToken)) {
    return fail("The query must select from a single table.");
  }
  let schema: string | null = null;
  let table = normalizeIdentifier(tableToken);
  pos += 1;
  if (isPunct(tokens[pos], ".")) {
    const second = tokens[pos + 1];
    if (!isIdentifierToken(second)) {
      return fail("Invalid table reference in FROM clause.");
    }
    schema = table;
    table = normalizeIdentifier(second);
    pos += 2;
    if (isPunct(tokens[pos], ".")) {
      return fail("Three-part table names are not supported for quick filtering.");
    }
  }

  let alias: string | null = null;
  const aliasCandidate = tokens[pos];
  if (aliasCandidate) {
    if (isPunct(aliasCandidate, ",")) {
      return fail("Queries selecting from multiple tables cannot be quick-filtered.");
    }
    if (isPunct(aliasCandidate, "(")) {
      return fail("Table functions in FROM cannot be quick-filtered.");
    }
    if (isIdentifierToken(aliasCandidate)) {
      if (aliasCandidate.type === "word" && aliasCandidate.upper === "AS") {
        const aliasToken = tokens[pos + 1];
        if (!isIdentifierToken(aliasToken)) {
          return fail("Invalid table alias in FROM clause.");
        }
        alias = normalizeIdentifier(aliasToken);
        pos += 2;
      } else if (!isClauseCandidate(aliasCandidate)) {
        alias = normalizeIdentifier(aliasCandidate);
        pos += 1;
      }
    }
  }

  let whereIndex = -1;
  let orderIndex = -1;
  let limitIndex = -1;
  let offsetIndex = -1;
  let fetchIndex = -1;
  let forIndex = -1;
  let inFromClause = true;
  let clauseDepth = 0;

  for (let i = pos; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isPunct(token, "(")) {
      clauseDepth += 1;
      continue;
    }
    if (isPunct(token, ")")) {
      clauseDepth -= 1;
      if (clauseDepth < 0) return fail("The query has unbalanced parentheses.");
      continue;
    }
    if (clauseDepth > 0) continue;
    if (isPunct(token, ",")) {
      if (inFromClause) {
        return fail("Queries selecting from multiple tables cannot be quick-filtered.");
      }
      continue;
    }
    if (token.type !== "word") {
      if (inFromClause) {
        return fail("Unsupported FROM clause for quick filtering (only a single table can be filtered).");
      }
      continue;
    }
    const upper = token.upper;
    if (
      JOIN_KEYWORDS.has(upper) ||
      upper === "ON" ||
      upper === "USING"
    ) {
      return fail("Queries using JOINs cannot be quick-filtered.");
    }
    if (upper === "GROUP" || upper === "HAVING" || upper === "WINDOW") {
      return fail("Queries with GROUP BY, HAVING, or window clauses cannot be quick-filtered.");
    }
    if (SET_OPERATIONS.has(upper)) {
      return fail("UNION/INTERSECT/EXCEPT queries cannot be quick-filtered.");
    }
    if (upper === "DISTINCT") {
      return fail("DISTINCT queries cannot be quick-filtered.");
    }
    if (upper === "INTO") {
      return fail("SELECT INTO queries cannot be quick-filtered.");
    }
    if (upper === "WHERE") {
      if (whereIndex !== -1) {
        return fail("The query contains multiple WHERE clauses.");
      }
      if (
        orderIndex !== -1 ||
        limitIndex !== -1 ||
        offsetIndex !== -1 ||
        fetchIndex !== -1 ||
        forIndex !== -1
      ) {
        return fail("WHERE must appear before ORDER BY, LIMIT, or OFFSET.");
      }
      inFromClause = false;
      whereIndex = i;
      continue;
    }
    if (upper === "ORDER") {
      const nextToken = tokens[i + 1];
      if (!(nextToken && nextToken.type === "word" && nextToken.upper === "BY")) {
        return fail("ORDER must be followed by BY.");
      }
      if (orderIndex !== -1) return fail("The query contains multiple ORDER BY clauses.");
      inFromClause = false;
      orderIndex = i;
      continue;
    }
    if (upper === "LIMIT") {
      if (limitIndex !== -1) return fail("The query contains multiple LIMIT clauses.");
      inFromClause = false;
      limitIndex = i;
      continue;
    }
    if (upper === "OFFSET") {
      if (offsetIndex !== -1) return fail("The query contains multiple OFFSET clauses.");
      inFromClause = false;
      offsetIndex = i;
      continue;
    }
    if (upper === "FETCH") {
      if (fetchIndex !== -1) return fail("The query contains multiple FETCH clauses.");
      inFromClause = false;
      fetchIndex = i;
      continue;
    }
    if (upper === "FOR") {
      if (forIndex !== -1) return fail("The query contains multiple FOR clauses.");
      inFromClause = false;
      forIndex = i;
      continue;
    }
    if (inFromClause) {
      return fail("Unsupported FROM clause for quick filtering (only a single table can be filtered).");
    }
  }
  if (clauseDepth !== 0) {
    return fail("The query has unbalanced parentheses.");
  }

  const contentEnd = semicolon && semicolonStart !== null ? semicolonStart : sql.length;
  const clauseEntries: Array<{
    key: "orderBy" | "limit" | "offset" | "fetch" | "for";
    index: number;
  }> = [];
  if (orderIndex !== -1) clauseEntries.push({ key: "orderBy", index: orderIndex });
  if (limitIndex !== -1) clauseEntries.push({ key: "limit", index: limitIndex });
  if (offsetIndex !== -1) clauseEntries.push({ key: "offset", index: offsetIndex });
  if (fetchIndex !== -1) clauseEntries.push({ key: "fetch", index: fetchIndex });
  if (forIndex !== -1) clauseEntries.push({ key: "for", index: forIndex });
  clauseEntries.sort((left, right) => left.index - right.index);

  const spanFor = (index: number): ClauseSpan => {
    let end = contentEnd;
    for (const entry of clauseEntries) {
      if (entry.index > index) {
        end = tokens[entry.index].start;
        break;
      }
    }
    return { start: tokens[index].start, end };
  };

  let orderBy: ClauseSpan | null = null;
  let limit: ClauseSpan | null = null;
  let offset: ClauseSpan | null = null;
  for (const entry of clauseEntries) {
    if (entry.key === "orderBy") orderBy = spanFor(entry.index);
    else if (entry.key === "limit") limit = spanFor(entry.index);
    else if (entry.key === "offset") offset = spanFor(entry.index);
  }
  const where =
    whereIndex === -1
      ? null
      : {
          start: tokens[whereIndex].start,
          end:
            clauseEntries.find((entry) => entry.index > whereIndex) !== undefined
              ? tokens[
                  clauseEntries.find((entry) => entry.index > whereIndex)!.index
                ].start
              : contentEnd,
        };

  let trailingClauseStart: number | null = null;
  if (clauseEntries.length > 0) {
    trailingClauseStart = tokens[clauseEntries[0].index].start;
  }

  return {
    ok: true,
    schema,
    table,
    alias,
    where,
    orderBy,
    limit,
    offset,
    trailingClauseStart,
    contentEnd,
    semicolon,
  };
}

type FilterValidation =
  | { ok: true; expression: string }
  | { ok: false; reason: string };

function validateFilterExpression(raw: string): FilterValidation {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, expression: "" };

  const initial = scanSql(trimmed);
  if (initial.error) return fail(initial.error);
  let tokens = initial.tokens;
  if (tokens.length === 0) {
    return fail("Filter expression is empty.");
  }

  let expression = trimmed;
  if (tokens[0].type === "word" && tokens[0].upper === "WHERE") {
    expression = trimmed.slice(tokens[0].end).trim();
    if (!expression) return fail("Filter expression is empty.");
    const rest = scanSql(expression);
    if (rest.error) return fail(rest.error);
    tokens = rest.tokens;
    if (tokens.length === 0) return fail("Filter expression is empty.");
  }

  let depth = 0;
  for (const token of tokens) {
    if (isPunct(token, "(")) {
      depth += 1;
      continue;
    }
    if (isPunct(token, ")")) {
      depth -= 1;
      if (depth < 0) return fail("Filter expression has unbalanced parentheses.");
      continue;
    }
    if (isPunct(token, ";")) {
      return fail("Filter expression must not contain semicolons.");
    }
    if (depth === 0 && token.type === "word" && FILTER_FORBIDDEN_KEYWORDS.has(token.upper)) {
      return fail(
        `Filter expression must be a WHERE expression (unexpected top-level ${token.upper}).`,
      );
    }
  }
  if (depth !== 0) return fail("Filter expression has unbalanced parentheses.");
  return { ok: true, expression };
}

function rebuildQuery(
  sql: string,
  analysis: QuickFilterAnalysisSuccess,
  expression: string,
): string {
  const hasWhere = analysis.where !== null;
  let prefix: string;
  let suffix: string;

  if (hasWhere && analysis.where) {
    prefix = sql.slice(0, analysis.where.start).trimEnd();
    suffix = sql.slice(analysis.where.end, analysis.contentEnd).trim();
  } else if (analysis.trailingClauseStart !== null) {
    const boundary = Math.min(analysis.trailingClauseStart, analysis.contentEnd);
    prefix = sql.slice(0, boundary).trimEnd();
    suffix = sql.slice(boundary, analysis.contentEnd).trim();
  } else {
    prefix = sql.slice(0, analysis.contentEnd).trimEnd();
    suffix = "";
  }

  const semicolon = analysis.semicolon ? ";" : "";
  if (!expression) {
    if (!hasWhere) return sql;
    if (!suffix) return `${prefix}${semicolon}`;
    return `${prefix}\n${suffix}${semicolon}`;
  }

  const withWhere = `${prefix}\nWHERE ${expression}`;
  if (!suffix) return `${withWhere}${semicolon}`;
  return `${withWhere}\n${suffix}${semicolon}`;
}

/**
 * Builds a single-table SELECT with the top-level WHERE clause replaced by
 * `filter`, or injected when the base query has no WHERE. ORDER BY, LIMIT,
 * OFFSET (and other trailing clauses), quoted strings, comments, and trailing
 * semicolons are preserved. An empty filter removes any top-level WHERE; if
 * the query had no WHERE, it is returned unchanged.
 */
export function buildQuickFilterSql(sql: string, filter: string): QuickFilterResult {
  const analysis = analyzeQuickFilterQuery(sql);
  if (!analysis.ok) return fail(analysis.reason);
  const validated = validateFilterExpression(filter ?? "");
  if (!validated.ok) return fail(validated.reason);
  return {
    ok: true,
    sql: rebuildQuery(sql, analysis, validated.expression),
    filter: validated.expression,
    schema: analysis.schema,
    table: analysis.table,
    alias: analysis.alias,
  };
}

/** Alias with a more action-oriented name for UI callers. */
export const applyQuickFilter = buildQuickFilterSql;

/**
 * Builds a quoted single-table SELECT from relation metadata (for example the
 * table/view double-clicked in the sidebar) and applies the quick filter.
 */
export function buildTableQuickFilterSql(
  target: QuickFilterTableTarget,
  filter: string,
): QuickFilterResult {
  const name = (target.name ?? "").trim();
  if (!name) return fail("Table name must not be empty.");
  const schema = target.schema?.trim() ? target.schema.trim() : null;
  const qualified = schema
    ? quoteQualifiedName([schema, name])
    : quoteIdentifier(name);

  let columns = "*";
  if (Array.isArray(target.columns)) {
    if (target.columns.length === 0) {
      return fail("Select at least one column to quick-filter.");
    }
    columns = target.columns.map((column) => quoteIdentifier(column)).join(", ");
  }

  let sql = `SELECT ${columns} FROM ${qualified}`;
  if (target.orderBy?.trim()) {
    sql += `\nORDER BY ${target.orderBy.trim()}`;
  }
  if (target.limit !== undefined && target.limit !== null) {
    if (!Number.isInteger(target.limit) || target.limit < 0) {
      return fail("LIMIT must be a non-negative whole number.");
    }
    sql += `\nLIMIT ${target.limit}`;
  }
  if (target.offset !== undefined && target.offset !== null) {
    if (!Number.isInteger(target.offset) || target.offset < 0) {
      return fail("OFFSET must be a non-negative whole number.");
    }
    sql += `\nOFFSET ${target.offset}`;
  }
  return buildQuickFilterSql(`${sql};`, filter);
}

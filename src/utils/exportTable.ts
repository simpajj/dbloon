import {
  findTopLevelSemicolons,
  quoteIdentifier,
  quoteQualifiedName,
} from "./sql";

export type TableExportQueryField =
  | "table"
  | "columns"
  | "where"
  | "orderBy"
  | "limit";

export type TableExportQueryError = {
  field: TableExportQueryField;
  message: string;
};

export type TableExportQueryInput = {
  schema: string | null;
  table: string;
  columns: string[];
  where?: string;
  orderBy?: string;
  limit?: string;
};

export type TableExportQueryResult = {
  sql: string | null;
  errors: TableExportQueryError[];
};

function stripClausePrefix(value: string, pattern: RegExp): string {
  return value.trim().replace(pattern, "").trim();
}

function hasSemicolon(clause: string): boolean {
  return findTopLevelSemicolons(clause).length > 0;
}

function hasUnclosedBlockComment(sql: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (depth === 0) {
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < sql.length) {
          if (sql[i] === quote) {
            if (sql[i + 1] === quote) {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "-" && next === "-") {
        const newline = sql.indexOf("\n", i + 2);
        i = newline === -1 ? sql.length : newline + 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        depth = 1;
        i += 2;
        continue;
      }
      i += 1;
    } else if (ch === "/" && next === "*") {
      depth += 1;
      i += 2;
    } else if (ch === "*" && next === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return depth > 0;
}

function parseClause(
  value: string | undefined,
  field: TableExportQueryField,
  label: string,
  prefix: RegExp,
): { clause: string | null; error: TableExportQueryError | null } {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return { clause: null, error: null };
  const clause = stripClausePrefix(trimmed, prefix);
  if (!clause) {
    return {
      clause: null,
      error: { field, message: `${label} clause is incomplete.` },
    };
  }
  if (hasSemicolon(clause)) {
    return {
      clause: null,
      error: {
        field,
        message: `${label} must be a single clause without semicolons.`,
      },
    };
  }
  if (hasUnclosedBlockComment(clause)) {
    return {
      clause: null,
      error: { field, message: `${label} contains an unclosed /* comment.` },
    };
  }
  return { clause, error: null };
}

function parseLimit(value: string | undefined): {
  clause: string | null;
  error: TableExportQueryError | null;
} {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return { clause: null, error: null };
  const raw = stripClausePrefix(trimmed, /^limit\b/i);
  if (!raw) {
    return {
      clause: null,
      error: { field: "limit", message: "LIMIT clause is incomplete." },
    };
  }
  if (hasSemicolon(raw) || !/^\d+$/.test(raw)) {
    return {
      clause: null,
      error: {
        field: "limit",
        message: "LIMIT must be a non-negative whole number.",
      },
    };
  }
  const normalized = raw.replace(/^0+(?=\d)/, "");
  return { clause: normalized, error: null };
}

/**
 * Builds a single-table SELECT for streaming export. Identifiers are always
 * double-quoted; optional clauses are validated and appended without allowing
 * additional statements. A blank LIMIT means all rows (no cap).
 */
export function buildTableExportQuery(
  input: TableExportQueryInput,
): TableExportQueryResult {
  const errors: TableExportQueryError[] = [];
  const table = input.table;
  if (!table || table.trim().length === 0) {
    errors.push({ field: "table", message: "Table name must not be empty." });
  }
  if (input.columns.length === 0) {
    errors.push({
      field: "columns",
      message: "Select at least one column to export.",
    });
  }

  const where = parseClause(input.where, "where", "WHERE", /^where\b/i);
  if (where.error) errors.push(where.error);

  const orderBy = parseClause(
    input.orderBy,
    "orderBy",
    "ORDER BY",
    /^order\s+by\b/i,
  );
  if (orderBy.error) errors.push(orderBy.error);

  const limit = parseLimit(input.limit);
  if (limit.error) errors.push(limit.error);

  if (errors.length > 0) {
    return { sql: null, errors };
  }

  const schema =
    input.schema !== null && input.schema.length > 0 ? input.schema : null;
  const qualifiedTable = schema
    ? quoteQualifiedName([schema, table])
    : quoteIdentifier(table);
  const columnList = input.columns.map(quoteIdentifier).join(", ");

  const lines = [`SELECT ${columnList}`, `FROM ${qualifiedTable}`];
  if (where.clause !== null) lines.push(`WHERE ${where.clause}`);
  if (orderBy.clause !== null) lines.push(`ORDER BY ${orderBy.clause}`);
  if (limit.clause !== null) lines.push(`LIMIT ${limit.clause}`);

  return { sql: lines.join("\n"), errors: [] };
}

export function exportFileBasename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

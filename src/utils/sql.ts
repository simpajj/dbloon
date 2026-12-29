export type TextSelection = {
  from: number;
  to: number;
};

/**
 * Quote a SQL identifier with double quotes (valid for both PostgreSQL and
 * SQLite), escaping embedded double quotes by doubling them.
 */
export function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteQualifiedName(parts: string[]): string {
  return parts.map(quoteIdentifier).join(".");
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function matchDollarTag(sql: string, index: number): string | null {
  if (sql[index] !== "$") return null;
  if (isIdentChar(sql[index - 1])) return null;
  const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(index));
  return match ? match[0] : null;
}

function skipQuoted(sql: string, index: number, quote: string): number {
  let i = index + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return i;
}

/** Skip a PostgreSQL dollar-quoted body starting at `index`. Returns index after closing tag or EOF. */
function skipDollarQuoted(sql: string, index: number, tag: string): number {
  const end = sql.indexOf(tag, index + tag.length);
  return end === -1 ? sql.length : end + tag.length;
}

function skipBlockComment(sql: string, index: number): number {
  let depth = 1;
  let i = index + 2;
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
  return i;
}

function skipLineComment(sql: string, index: number): number {
  const newline = sql.indexOf("\n", index + 2);
  return newline === -1 ? sql.length : newline + 1;
}

/** Finds top-level semicolons, ignoring strings, comments, quoted identifiers, and dollar-quoted bodies. */
export function findTopLevelSemicolons(sql: string): number[] {
  const semicolons: number[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i = skipLineComment(sql, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(sql, i);
      continue;
    }
    if (ch === "'") {
      i = skipQuoted(sql, i, "'");
      continue;
    }
    if (ch === '"') {
      i = skipQuoted(sql, i, '"');
      continue;
    }
    if (ch === "`") {
      i = skipQuoted(sql, i, "`");
      continue;
    }
    if (ch === "[") {
      const close = sql.indexOf("]", i + 1);
      i = close === -1 ? sql.length : close + 1;
      continue;
    }
    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        i = skipDollarQuoted(sql, i, tag);
        continue;
      }
    }
    if (ch === ";") {
      semicolons.push(i);
    }
    i += 1;
  }
  return semicolons;
}

/** True if the fragment contains at least one token that is not whitespace, a comment, or a bare semicolon. */
function hasSqlContent(fragment: string): boolean {
  let i = 0;
  while (i < fragment.length) {
    const ch = fragment[i];
    const next = fragment[i + 1];
    if (/\s/.test(ch) || ch === ";") {
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      i = skipLineComment(fragment, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(fragment, i);
      continue;
    }
    return true;
  }
  return false;
}

type Segment = { start: number; end: number };

function splitStatements(sql: string): Segment[] {
  const semicolons = findTopLevelSemicolons(sql);
  const segments: Segment[] = [];
  let start = 0;
  for (const semi of semicolons) {
    segments.push({ start, end: semi + 1 });
    start = semi + 1;
  }
  segments.push({ start, end: sql.length });
  return segments;
}

/**
 * Extract the single SQL statement to execute from the editor:
 * - a non-empty selection is used verbatim (trimmed)
 * - otherwise the statement containing the cursor is returned
 * Semicolons inside strings, quoted identifiers, `--` / block comments, and
 * PostgreSQL `$$` / `$tag$` bodies are ignored.
 */
export function extractStatement(
  sql: string,
  cursor: number,
  selection?: TextSelection | null,
): string | null {
  if (selection && selection.to > selection.from) {
    const from = Math.max(0, Math.min(sql.length, selection.from));
    const to = Math.max(from, Math.min(sql.length, selection.to));
    const trimmed = sql.slice(from, to).trim();
    return hasSqlContent(trimmed) ? trimmed : null;
  }

  const segments = splitStatements(sql);
  if (segments.length === 0) return null;

  const clamped = Math.max(0, Math.min(sql.length, cursor));
  let chosen = segments.length - 1;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (i === segments.length - 1) {
      if (clamped <= segment.end) {
        chosen = i;
        break;
      }
    } else if (clamped < segment.end) {
      chosen = i;
      break;
    }
  }

  const candidate = (index: number): string | null => {
    const trimmed = sql.slice(segments[index].start, segments[index].end).trim();
    return hasSqlContent(trimmed) ? trimmed : null;
  };

  const direct = candidate(chosen);
  if (direct !== null) return direct;

  // Cursor on trailing whitespace/semicolons: prefer the previous statement,
  // then the next one.
  for (let i = chosen - 1; i >= 0; i -= 1) {
    const value = candidate(i);
    if (value !== null) return value;
  }
  for (let i = chosen + 1; i < segments.length; i += 1) {
    const value = candidate(i);
    if (value !== null) return value;
  }
  return null;
}

function tokenizeSqlWords(sql: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      i = skipLineComment(sql, i);
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(sql, i);
      continue;
    }
    if (ch === "'") {
      i = skipQuoted(sql, i, "'");
      continue;
    }
    if (ch === '"') {
      i = skipQuoted(sql, i, '"');
      continue;
    }
    if (ch === "`") {
      i = skipQuoted(sql, i, "`");
      continue;
    }
    if (ch === "[") {
      const close = sql.indexOf("]", i + 1);
      i = close === -1 ? sql.length : close + 1;
      continue;
    }
    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        i = skipDollarQuoted(sql, i, tag);
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      words.push(sql.slice(i, j).toUpperCase());
      i = j;
      continue;
    }
    i += 1;
  }
  return words;
}

/**
 * Conservative read-only classification used for the row-cap truncation
 * warning. Anything that is not clearly a read statement (or a read-only CTE)
 * is treated as potentially mutating.
 */
export function isReadOnlySql(sql: string): boolean {
  const words = tokenizeSqlWords(sql);
  if (words.length === 0) return true;
  const first = words[0];

  if (first === "SELECT" || first === "SHOW" || first === "VALUES" || first === "TABLE") {
    return true;
  }
  if (first === "WITH") {
    for (const word of words.slice(1)) {
      if (word === "INSERT" || word === "UPDATE" || word === "DELETE" || word === "MERGE") {
        return false;
      }
    }
    return true;
  }
  if (first === "EXPLAIN") {
    const analyze = words.includes("ANALYZE");
    if (analyze) {
      for (const word of words) {
        if (word === "INSERT" || word === "UPDATE" || word === "DELETE" || word === "MERGE") {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}

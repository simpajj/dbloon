import type { CellValue, DbDriver } from "../bindings";

export type JsonPathSegment = string | number;

export type JsonObjectEntry = {
  key: string;
  value: JsonNode;
};

/**
 * Lossless JSON syntax tree. Numbers keep their exact source lexeme instead of
 * being coerced through `Number()`, so 64-bit integers and arbitrary-precision
 * decimals can be displayed/extracted without rounding. Containers retain
 * their source slice (`raw`) for copying/display.
 */
export type JsonNode =
  | { kind: "null"; raw: string }
  | { kind: "boolean"; value: boolean; raw: string }
  | { kind: "number"; raw: string }
  | { kind: "string"; value: string; raw: string }
  | { kind: "array"; items: JsonNode[]; raw: string }
  | { kind: "object"; entries: JsonObjectEntry[]; raw: string };

const MAX_JSON_DEPTH = 512;
const JSON_NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const CANONICAL_INTEGER_RE = /^-?(?:0|[1-9]\d*)$/;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const SIMPLE_LABEL_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SQLITE_SIMPLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isJsonWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function scanJsonString(
  text: string,
  start: number,
): { value: string; index: number } | null {
  if (text[start] !== '"') return null;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const raw = text.slice(start, i + 1);
      try {
        const value: unknown = JSON.parse(raw);
        if (typeof value !== "string") return null;
        return { value, index: i + 1 };
      } catch {
        return null;
      }
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch.charCodeAt(0) < 0x20) return null;
    i += 1;
  }
  return null;
}

function scanJsonNumber(text: string, start: number): string | null {
  JSON_NUMBER_RE.lastIndex = start;
  const match = JSON_NUMBER_RE.exec(text);
  return match ? match[0] : null;
}

type ParsedNode = { node: JsonNode; index: number };

function parseJsonAt(
  text: string,
  start: number,
  depth: number,
): ParsedNode | null {
  if (depth > MAX_JSON_DEPTH) return null;
  let i = start;
  const skipWhitespace = () => {
    while (i < text.length && isJsonWhitespace(text[i])) i += 1;
  };

  skipWhitespace();
  if (i >= text.length) return null;
  const ch = text[i];

  if (ch === "n") {
    if (text.startsWith("null", i)) {
      return { node: { kind: "null", raw: "null" }, index: i + 4 };
    }
    return null;
  }
  if (ch === "t") {
    if (text.startsWith("true", i)) {
      return {
        node: { kind: "boolean", value: true, raw: "true" },
        index: i + 4,
      };
    }
    return null;
  }
  if (ch === "f") {
    if (text.startsWith("false", i)) {
      return {
        node: { kind: "boolean", value: false, raw: "false" },
        index: i + 5,
      };
    }
    return null;
  }
  if (ch === '"') {
    const parsed = scanJsonString(text, i);
    if (!parsed) return null;
    return {
      node: {
        kind: "string",
        value: parsed.value,
        raw: text.slice(i, parsed.index),
      },
      index: parsed.index,
    };
  }
  if (ch === "-" || (ch >= "0" && ch <= "9")) {
    const raw = scanJsonNumber(text, i);
    if (raw === null) return null;
    return { node: { kind: "number", raw }, index: i + raw.length };
  }
  if (ch === "[") {
    i += 1;
    skipWhitespace();
    const items: JsonNode[] = [];
    if (text[i] === "]") {
      i += 1;
      return {
        node: { kind: "array", items, raw: text.slice(start, i) },
        index: i,
      };
    }
    while (i < text.length) {
      const item = parseJsonAt(text, i, depth + 1);
      if (!item) return null;
      items.push(item.node);
      i = item.index;
      skipWhitespace();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        return {
          node: { kind: "array", items, raw: text.slice(start, i) },
          index: i,
        };
      }
      return null;
    }
    return null;
  }
  if (ch === "{") {
    i += 1;
    skipWhitespace();
    const entries: JsonObjectEntry[] = [];
    if (text[i] === "}") {
      i += 1;
      return {
        node: { kind: "object", entries, raw: text.slice(start, i) },
        index: i,
      };
    }
    while (i < text.length) {
      skipWhitespace();
      const key = scanJsonString(text, i);
      if (!key) return null;
      i = key.index;
      skipWhitespace();
      if (text[i] !== ":") return null;
      i += 1;
      const value = parseJsonAt(text, i, depth + 1);
      if (!value) return null;
      entries.push({ key: key.value, value: value.node });
      i = value.index;
      skipWhitespace();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        return {
          node: { kind: "object", entries, raw: text.slice(start, i) },
          index: i,
        };
      }
      return null;
    }
    return null;
  }
  return null;
}

/** Parse valid JSON without rounding numbers. Returns `null` for invalid input. */
export function parseJsonLossless(raw: string): JsonNode | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = parseJsonAt(raw, 0, 0);
    if (!parsed) return null;
    let i = parsed.index;
    while (i < raw.length && isJsonWhitespace(raw[i])) i += 1;
    if (i !== raw.length) return null;
    return parsed.node;
  } catch {
    return null;
  }
}

/** Extract a nested node by object keys and array indices. */
export function extractJsonPathFromNode(
  node: JsonNode,
  path: readonly JsonPathSegment[],
): JsonNode | undefined {
  let current: JsonNode = node;
  for (const segment of path) {
    if (current.kind === "object") {
      if (typeof segment !== "string") return undefined;
      let found: JsonNode | undefined;
      for (const entry of current.entries) {
        if (entry.key === segment) found = entry.value;
      }
      if (found === undefined) return undefined;
      current = found;
    } else if (current.kind === "array") {
      if (
        typeof segment !== "number" ||
        !Number.isInteger(segment) ||
        segment < 0 ||
        segment >= current.items.length
      ) {
        return undefined;
      }
      current = current.items[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** Parse a raw JSON string and extract a value by path. */
export function extractJsonPath(
  raw: string,
  path: readonly JsonPathSegment[],
): JsonNode | undefined {
  const root = parseJsonLossless(raw);
  if (!root) return undefined;
  return extractJsonPathFromNode(root, path);
}

/**
 * Human-readable display text for a parsed JSON node. Strings are shown
 * unquoted, numbers keep their exact source lexeme, and containers display
 * their original raw JSON text.
 */
export function formatJsonNodeDisplay(node: JsonNode): string {
  switch (node.kind) {
    case "null":
      return "null";
    case "boolean":
      return node.value ? "true" : "false";
    case "number":
      return node.raw;
    case "string":
      return node.value;
    case "array":
    case "object":
      return node.raw;
  }
}

/**
 * Extract a value by path and format it for display. Returns `null` when the
 * JSON is invalid or the path is missing (an explicit JSON `null` displays as
 * `"null"`).
 */
export function formatJsonPathValue(
  raw: string,
  path: readonly JsonPathSegment[],
): string | null {
  const node = extractJsonPath(raw, path);
  return node === undefined ? null : formatJsonNodeDisplay(node);
}

/**
 * Convert a parsed JSON node into a lossless `CellValue` for virtual grid
 * columns. Integers that fit signed 64-bit become `i64`; other numbers stay
 * exact text so precision/scale are never rounded through `Number()`.
 */
export function jsonNodeToCellValue(node: JsonNode): CellValue {
  switch (node.kind) {
    case "null":
      return { type: "null" };
    case "boolean":
      return { type: "bool", value: node.value };
    case "string":
      return { type: "text", value: node.value };
    case "number": {
      if (node.raw !== "-0" && CANONICAL_INTEGER_RE.test(node.raw)) {
        try {
          const integer = BigInt(node.raw);
          if (integer >= INT64_MIN && integer <= INT64_MAX) {
            return { type: "i64", value: node.raw };
          }
        } catch {
          // Fall through to exact text.
        }
      }
      return { type: "text", value: node.raw };
    }
    case "array":
    case "object":
      return { type: "json", value: node.raw };
  }
}

/** Extract a path from a JSON/text cell and convert it to a grid `CellValue`. */
export function extractJsonPathCell(
  cell: CellValue,
  path: readonly JsonPathSegment[],
): CellValue {
  if (cell.type !== "json" && cell.type !== "text") return { type: "null" };
  const node = extractJsonPath(cell.value, path);
  if (node === undefined) return { type: "null" };
  return jsonNodeToCellValue(node);
}

/** Human-friendly path label, e.g. `payload.items[0].sku`. */
export function formatJsonPathLabel(
  path: readonly JsonPathSegment[],
): string {
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else if (SIMPLE_LABEL_RE.test(segment)) {
      out += out.length === 0 ? segment : `.${segment}`;
    } else {
      out += `[${JSON.stringify(segment)}]`;
    }
  }
  return out;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * PostgreSQL JSON path expression. Intermediate segments use `->`, the final
 * segment uses `->>` (text extraction), and array indices are integers.
 */
export function formatPostgresJsonPath(
  column: string,
  path: readonly JsonPathSegment[],
): string {
  const base = column.trim() || "col";
  if (path.length === 0) return base;
  let expression = base;
  path.forEach((segment, index) => {
    const operator = index === path.length - 1 ? "->>" : "->";
    if (typeof segment === "number") {
      expression += ` ${operator} ${segment}`;
    } else {
      expression += ` ${operator} ${sqlStringLiteral(segment)}`;
    }
  });
  return expression;
}

/**
 * SQLite JSON path expression using `json_extract(col, '$.path')`, with array
 * indices as `[n]` and non-simple keys as quoted labels.
 */
export function formatSqliteJsonPath(
  column: string,
  path: readonly JsonPathSegment[],
): string {
  const base = column.trim() || "col";
  let jsonPath = "$";
  for (const segment of path) {
    if (typeof segment === "number") {
      jsonPath += `[${segment}]`;
    } else if (SQLITE_SIMPLE_KEY_RE.test(segment)) {
      jsonPath += `.${segment}`;
    } else {
      jsonPath += `.${JSON.stringify(segment)}`;
    }
  }
  return `json_extract(${base}, ${sqlStringLiteral(jsonPath)})`;
}

/** Format a dialect-aware JSON path expression for the active driver. */
export function formatJsonSqlPath(
  driver: DbDriver,
  column: string,
  path: readonly JsonPathSegment[],
): string {
  switch (driver) {
    case "postgres":
      return formatPostgresJsonPath(column, path);
    case "sqlite":
      return formatSqliteJsonPath(column, path);
  }
}

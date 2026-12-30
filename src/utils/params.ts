import type { CellValue, QueryParam } from "../bindings";

export type NamedParameter = {
  kind: "named";
  /** Parameter name without the leading colon. */
  name: string;
  /** Canonical placeholder token (`:name`), matching `QueryParam.name`. */
  token: string;
};

export type PositionalParameter = {
  kind: "positional";
  /** 1-based positional index. */
  index: number;
  /** Canonical placeholder token (`$1`), matching `QueryParam.name`. */
  token: string;
};

export type DetectedParameter = NamedParameter | PositionalParameter;

function isIdentifierChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
}

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z]/.test(ch);
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9]/.test(ch);
}

function matchDollarTag(sql: string, index: number): string | null {
  if (sql[index] !== "$") return null;
  if (isIdentifierChar(sql[index - 1])) return null;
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
  let i = index + 2;
  while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
  return i;
}

function parsePositional(
  sql: string,
  index: number,
): { index: number; end: number } | null {
  if (isIdentifierChar(sql[index - 1])) return null;
  let j = index + 1;
  if (!isAsciiDigit(sql[j])) return null;
  const digitsStart = j;
  while (isAsciiDigit(sql[j])) j += 1;
  if (isIdentifierChar(sql[j])) return null;
  const digits = sql.slice(digitsStart, j);
  let value: bigint;
  try {
    value = BigInt(digits);
  } catch {
    return null;
  }
  if (value <= 0n || value > 4_294_967_295n) return null;
  return { index: Number(value), end: j };
}

function parseNamed(
  sql: string,
  index: number,
): { name: string; end: number } | null {
  let j = index + 1;
  if (!(isAsciiLetter(sql[j]) || sql[j] === "_")) return null;
  j += 1;
  while (
    j < sql.length &&
    (isAsciiLetter(sql[j]) || isAsciiDigit(sql[j]) || sql[j] === "_")
  ) {
    j += 1;
  }
  return { name: sql.slice(index + 1, j), end: j };
}

/**
 * Detects unique `:name` and `$1` placeholders in first-appearance order,
 * ignoring single/double/backtick/bracket quotes, line and nested block
 * comments, PostgreSQL `$$` / `$tag$` dollar-quoted bodies, `::` casts, and
 * `:=` assignments.
 */
export function detectParameters(sql: string): DetectedParameter[] {
  const found: DetectedParameter[] = [];
  const seen = new Set<string>();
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
    if (ch === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        i = skipDollarQuoted(sql, i, tag);
        continue;
      }
      const positional = parsePositional(sql, i);
      if (positional) {
        const token = `$${positional.index}`;
        if (!seen.has(token)) {
          seen.add(token);
          found.push({
            kind: "positional",
            index: positional.index,
            token,
          });
        }
        i = positional.end;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === ":") {
      if (next === ":" || next === "=") {
        i += 2;
        continue;
      }
      const named = parseNamed(sql, i);
      if (named) {
        const token = `:${named.name}`;
        if (!seen.has(token)) {
          seen.add(token);
          found.push({ kind: "named", name: named.name, token });
        }
        i = named.end;
        continue;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return found;
}

export type ParameterInputType =
  | "text"
  | "integer"
  | "decimal"
  | "boolean"
  | "null"
  | "json";

export type ParameterInput = {
  type: ParameterInputType;
  value: string;
};

export const PARAMETER_INPUT_TYPE_OPTIONS: ReadonlyArray<{
  value: ParameterInputType;
  label: string;
}> = [
  { value: "text", label: "Text" },
  { value: "integer", label: "Integer" },
  { value: "decimal", label: "Decimal/Float" },
  { value: "boolean", label: "Boolean" },
  { value: "null", label: "NULL" },
  { value: "json", label: "JSON" },
];

export function defaultParameterInput(): ParameterInput {
  return { type: "text", value: "" };
}

export type ParameterConversion =
  | { ok: true; value: CellValue }
  | { ok: false; error: string };

const MIN_I64 = -(1n << 63n);
const MAX_I64 = (1n << 63n) - 1n;

/** Converts the prompt's typed input into a lossless wire `CellValue`. */
export function parameterInputToCellValue(
  input: ParameterInput,
): ParameterConversion {
  switch (input.type) {
    case "text":
      return { ok: true, value: { type: "text", value: input.value } };
    case "integer": {
      const trimmed = input.value.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return {
          ok: false,
          error: "Enter a signed 64-bit integer.",
        };
      }
      let parsed: bigint;
      try {
        parsed = BigInt(trimmed);
      } catch {
        return { ok: false, error: "Enter a signed 64-bit integer." };
      }
      if (parsed < MIN_I64 || parsed > MAX_I64) {
        return {
          ok: false,
          error: "Integer must be within the signed 64-bit range.",
        };
      }
      return { ok: true, value: { type: "i64", value: parsed.toString() } };
    }
    case "decimal": {
      const trimmed = input.value.trim();
      if (
        !/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/.test(
          trimmed,
        )
      ) {
        return {
          ok: false,
          error: "Enter a finite decimal or floating-point number.",
        };
      }
      const value = Number(trimmed);
      if (!Number.isFinite(value)) {
        return {
          ok: false,
          error: "Enter a finite decimal or floating-point number.",
        };
      }
      return { ok: true, value: { type: "f64", value } };
    }
    case "boolean":
      if (input.value === "true") {
        return { ok: true, value: { type: "bool", value: true } };
      }
      if (input.value === "false") {
        return { ok: true, value: { type: "bool", value: false } };
      }
      return { ok: false, error: "Choose true or false." };
    case "null":
      return { ok: true, value: { type: "null" } };
    case "json": {
      if (input.value.trim().length === 0) {
        return { ok: false, error: "Enter JSON text." };
      }
      try {
        JSON.parse(input.value);
      } catch {
        return { ok: false, error: "Enter valid JSON." };
      }
      return { ok: true, value: { type: "json", value: input.value } };
    }
    default:
      return { ok: false, error: "Unsupported parameter type." };
  }
}

export type BuildQueryParamsResult =
  | { ok: true; params: QueryParam[] }
  | { ok: false; token: string; error: string };

/** Builds the IPC binding list for the detected placeholders in order. */
export function buildQueryParams(
  placeholders: ReadonlyArray<DetectedParameter>,
  inputs: Record<string, ParameterInput>,
): BuildQueryParamsResult {
  const params: QueryParam[] = [];
  for (const placeholder of placeholders) {
    const input = inputs[placeholder.token] ?? defaultParameterInput();
    const converted = parameterInputToCellValue(input);
    if (!converted.ok) {
      return {
        ok: false,
        token: placeholder.token,
        error: converted.error,
      };
    }
    params.push({ name: placeholder.token, value: converted.value });
  }
  return { ok: true, params };
}

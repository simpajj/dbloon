import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CellValue, DbDriver } from "../bindings";
import { formatSqlLiteral } from "./copySql";

const driverArb = fc.constantFrom<DbDriver>("postgres", "sqlite");

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

const i64CellArb: fc.Arbitrary<CellValue> = fc.oneof(
  fc.bigInt({ min: I64_MIN, max: I64_MAX }).map((value) => ({
    type: "i64" as const,
    value: value.toString(),
  })),
  fc.constantFrom<CellValue>(
    { type: "i64", value: "-9223372036854775808" },
    { type: "i64", value: "9223372036854775807" },
    { type: "i64", value: "9007199254740993" },
    { type: "i64", value: "-9007199254740993" },
  ),
);

const textArb = fc.oneof(
  fc.string({ unit: "binary", maxLength: 80 }),
  fc.constantFrom(
    "O'Reilly",
    "'; DROP TABLE users; --",
    "'",
    "''",
    "\0",
    "é\n'",
    '{"sql":"it\'s"}',
  ),
);

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes: readonly number[]): string {
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    output += BASE64_ALPHABET[(n >> 18) & 63];
    output += BASE64_ALPHABET[(n >> 12) & 63];
    output += b1 === undefined ? "=" : BASE64_ALPHABET[(n >> 6) & 63];
    output += b2 === undefined ? "=" : BASE64_ALPHABET[n & 63];
  }
  return output;
}

function bytesToHex(bytes: readonly number[]): string {
  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("copy SQL literal properties", () => {
  it("encodes arbitrary text and json without throwing and escapes single quotes", () => {
    fc.assert(
      fc.property(
        driverArb,
        textArb,
        fc.constantFrom<"text" | "json">("text", "json"),
        (driver, value, type) => {
          const cell: CellValue = type === "text" ? { type: "text", value } : { type: "json", value };
          const literal = formatSqlLiteral(driver, cell);
          expect(literal.startsWith("'")).toBe(true);
          expect(literal.endsWith("'")).toBe(true);
          expect(literal.slice(1, -1).replace(/''/g, "'")).toBe(value);
          expect(literal.slice(1, -1).replace(/''/g, "")).not.toContain("'");
        },
      ),
      { numRuns: 300 },
    );
  });

  it("encodes arbitrary i64 values verbatim without Number() conversion", () => {
    fc.assert(
      fc.property(driverArb, i64CellArb, (driver, cell) => {
        expect(cell.type).toBe("i64");
        if (cell.type !== "i64") return;
        const literal = formatSqlLiteral(driver, cell);
        expect(literal).toBe(cell.value);
        expect(literal).not.toMatch(/["'.eE]/);
      }),
      { numRuns: 300 },
    );
  });

  it("keeps out-of-range i64 literals exact", () => {
    const values = [
      "9223372036854775807",
      "-9223372036854775808",
      "9007199254740993",
      "-9007199254740993",
    ];
    for (const driver of ["postgres", "sqlite"] as const) {
      for (const value of values) {
        expect(formatSqlLiteral(driver, { type: "i64", value })).toBe(value);
      }
    }
  });

  it("encodes arbitrary booleans per dialect", () => {
    fc.assert(
      fc.property(driverArb, fc.boolean(), (driver, value) => {
        const literal = formatSqlLiteral(driver, { type: "bool", value });
        const expected =
          driver === "postgres" ? (value ? "TRUE" : "FALSE") : value ? "1" : "0";
        expect(literal).toBe(expected);
      }),
      { numRuns: 100 },
    );
  });

  it("encodes arbitrary bytes as exact hex literals per dialect", () => {
    fc.assert(
      fc.property(
        driverArb,
        fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 64 }),
        (driver, bytes) => {
          const base64 = bytesToBase64(bytes);
          const hex = bytesToHex(bytes);
          const literal = formatSqlLiteral(driver, { type: "bytes", value: base64 });
          const expected = driver === "postgres" ? `'\\x${hex}'::bytea` : `X'${hex}'`;
          expect(literal).toBe(expected);
        },
      ),
      { numRuns: 300 },
    );
  });
});

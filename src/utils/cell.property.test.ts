import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CellValue } from "../bindings";
import {
  compareCells,
  formatCellValue,
  serializeRows,
  toCSV,
  toTSV,
} from "./cell";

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
    { type: "i64", value: "0" },
    { type: "i64", value: "-1" },
    { type: "i64", value: "1" },
  ),
);

const specialTexts = [
  "",
  '"',
  '""',
  ",",
  "\t",
  "\n",
  "\r",
  "a,b",
  "a\tb",
  "line1\nline2",
  "crlf\r\n",
  'say "hi"',
  "comma, quote\"\ttab\nnewline\rcarriage",
];

const textArb = fc.oneof(
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.constantFrom(...specialTexts),
);

const cellArb: fc.Arbitrary<CellValue> = fc.oneof(
  fc.constant<CellValue>({ type: "null" }),
  fc.boolean().map((value) => ({ type: "bool" as const, value })),
  i64CellArb,
  fc
    .double({ noNaN: true, noDefaultInfinity: true })
    .map((value) => ({ type: "f64" as const, value })),
  textArb.map((value) => ({ type: "text" as const, value })),
  textArb.map((value) => ({ type: "json" as const, value })),
  textArb.map((value) => ({ type: "bytes" as const, value })),
);

const rowsArb = fc.array(
  fc.array(cellArb, { minLength: 1, maxLength: 6 }),
  { minLength: 1, maxLength: 5 },
);

type ParsedField = { quoted: boolean; value: string };

function parseDelimited(text: string, delimiter: string): ParsedField[][] {
  const rows: ParsedField[][] = [];
  if (text.length === 0) return rows;
  let row: ParsedField[] = [];
  let i = 0;
  while (true) {
    let quoted = false;
    let value = "";
    if (text[i] === '"') {
      quoted = true;
      i += 1;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            value += '"';
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          value += text[i];
          i += 1;
        }
      }
    } else {
      const start = i;
      while (i < text.length && text[i] !== delimiter && text[i] !== "\n") {
        i += 1;
      }
      value = text.slice(start, i);
    }
    row.push({ quoted, value });
    if (i < text.length && text[i] === delimiter) {
      i += 1;
      continue;
    }
    if (i < text.length && text[i] === "\n") {
      i += 1;
      rows.push(row);
      row = [];
      if (i === text.length) {
        rows.push([{ quoted: false, value: "" }]);
        break;
      }
      continue;
    }
    rows.push(row);
    break;
  }
  return rows;
}

describe("cell utility properties", () => {
  it("i64 comparison is reflexive, antisymmetric, and transitive", () => {
    fc.assert(
      fc.property(i64CellArb, i64CellArb, i64CellArb, (a, b, c) => {
        expect(compareCells(a, a)).toBe(0);
        expect(compareCells(a, a, "desc")).toBe(0);
        const ab = compareCells(a, b);
        const ba = compareCells(b, a);
        expect([-1, 0, 1]).toContain(ab);
        expect(ab + ba).toBe(0);
        if (ab <= 0 && compareCells(b, c) <= 0) {
          expect(compareCells(a, c)).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("sorting i64 cells matches BigInt ordering beyond Number.MAX_SAFE_INTEGER", () => {
    fc.assert(
      fc.property(fc.array(i64CellArb, { maxLength: 40 }), (cells) => {
        const sorted = [...cells].sort((a, b) => compareCells(a, b));
        for (let i = 1; i < sorted.length; i += 1) {
          const previous = sorted[i - 1];
          const current = sorted[i];
          expect(compareCells(previous, current)).toBeLessThanOrEqual(0);
          if (previous.type === "i64" && current.type === "i64") {
            expect(BigInt(previous.value) <= BigInt(current.value)).toBe(true);
          }
        }
        const inputValues = cells.map((cell) => (cell.type === "i64" ? cell.value : ""));
        const sortedValues = sorted.map((cell) => (cell.type === "i64" ? cell.value : ""));
        expect([...sortedValues].sort()).toEqual([...inputValues].sort());
      }),
      { numRuns: 200 },
    );
  });

  it("CSV and TSV escaping round-trips quotes, delimiters, tabs, and newlines", () => {
    fc.assert(
      fc.property(rowsArb, (rows) => {
        for (const format of ["csv", "tsv"] as const) {
          const delimiter = format === "csv" ? "," : "\t";
          const output = format === "csv" ? toCSV(rows) : toTSV(rows);
          expect(typeof output).toBe("string");

          if (output === "") {
            expect(rows).toHaveLength(1);
            expect(rows[0]).toHaveLength(1);
            expect(rows[0][0].type).toBe("null");
            continue;
          }

          const parsed = parseDelimited(output, delimiter);
          expect(parsed).toHaveLength(rows.length);
          rows.forEach((row, rowIndex) => {
            expect(parsed[rowIndex]).toHaveLength(row.length);
            row.forEach((cell, colIndex) => {
              const field = parsed[rowIndex][colIndex];
              const raw = cell.type === "null" ? "" : formatCellValue(cell);
              expect(field.value).toBe(raw);
              if (cell.type === "null") {
                expect(field.quoted).toBe(false);
              } else {
                const needsQuotes =
                  raw.length === 0 ||
                  raw.includes('"') ||
                  raw.includes(delimiter) ||
                  raw.includes("\n") ||
                  raw.includes("\r");
                expect(field.quoted).toBe(needsQuotes);
              }
            });
          });
        }
        expect(typeof serializeRows(rows, "json")).toBe("string");
      }),
      { numRuns: 200 },
    );
  });
});

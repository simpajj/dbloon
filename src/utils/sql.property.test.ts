import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  extractStatement,
  findTopLevelSemicolons,
  quoteIdentifier,
  quoteQualifiedName,
} from "./sql";

const sqlTokens = [
  "'",
  '"',
  "`",
  "[",
  "]",
  ";",
  "--",
  "/*",
  "*/",
  "$$",
  "$tag$",
  "$1",
  "\0",
  "SELECT",
  " ",
  "\n",
  "\r",
  "\t",
  "é",
  "🚀",
];

const tokenSqlArb = fc
  .array(fc.oneof(fc.constantFrom(...sqlTokens), fc.string({ unit: "binary", maxLength: 3 })), {
    maxLength: 40,
  })
  .map((parts) => parts.join(""));

const sqlArb = fc.oneof(fc.string({ unit: "binary", maxLength: 120 }), tokenSqlArb);

const selectionArb = fc.option(
  fc.record({
    from: fc.integer({ min: -30, max: 160 }),
    to: fc.integer({ min: -30, max: 160 }),
  }),
  { nil: undefined },
);

describe("SQL utility properties", () => {
  it("extractStatement never panics or returns out-of-bounds slices", () => {
    fc.assert(
      fc.property(
        sqlArb,
        fc.integer({ min: -30, max: 180 }),
        selectionArb,
        (sql, cursor, selection) => {
          const result = extractStatement(sql, cursor, selection);
          if (result !== null) {
            expect(typeof result).toBe("string");
            expect(result.length).toBeGreaterThan(0);
            expect(sql.includes(result)).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("extractStatement handles cursor offsets at and beyond the input boundaries", () => {
    fc.assert(
      fc.property(sqlArb, (sql) => {
        for (const cursor of [-10, 0, sql.length, sql.length + 10]) {
          const result = extractStatement(sql, cursor);
          if (result !== null) {
            expect(result.length).toBeGreaterThan(0);
            expect(sql.includes(result)).toBe(true);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it("findTopLevelSemicolons only returns valid semicolon indices", () => {
    fc.assert(
      fc.property(sqlArb, (sql) => {
        const semicolons = findTopLevelSemicolons(sql);
        for (const index of semicolons) {
          expect(index).toBeGreaterThanOrEqual(0);
          expect(index).toBeLessThan(sql.length);
          expect(sql[index]).toBe(";");
        }
      }),
      { numRuns: 200 },
    );
  });

  it("quoteIdentifier escapes every embedded double quote", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string({ unit: "binary", maxLength: 80 }), fc.constantFrom('"', '""', 'a"b', '""""')),
        (name) => {
          const quoted = quoteIdentifier(name);
          expect(quoted.startsWith('"')).toBe(true);
          expect(quoted.endsWith('"')).toBe(true);
          const inner = quoted.slice(1, -1);
          expect(inner.replace(/""/g, "")).not.toContain('"');
          expect(inner.replace(/""/g, '"')).toBe(name);
          const quoteCount = (name.match(/"/g) ?? []).length;
          expect(quoted.length).toBe(name.length + 2 + quoteCount);
          expect(quoteQualifiedName([name, "x"])).toBe(`${quoteIdentifier(name)}."x"`);
        },
      ),
      { numRuns: 300 },
    );
  });
});

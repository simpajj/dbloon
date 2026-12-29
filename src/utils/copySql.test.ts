import { describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta, DbDriver } from "../bindings";
import {
  formatSqlLiteral,
  formatSqlTableName,
  toSqlInList,
  toSqlInsert,
  toSqlInsertMultiRow,
  toSqlUpdate,
  toSqlWhere,
  type SqlCoordinate,
} from "./copySql";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const f64 = (value: number): CellValue => ({ type: "f64", value });
const text = (value: string): CellValue => ({ type: "text", value });
const json = (value: string): CellValue => ({ type: "json", value });
const bool = (value: boolean): CellValue => ({ type: "bool", value });
const bytes = (value: string): CellValue => ({ type: "bytes", value });
const nul: CellValue = { type: "null" };

const col = (name: string): ColumnMeta => ({
  name,
  typeName: "text",
  typeOid: null,
  nullable: true,
  primaryKey: false,
});

const cols = (...names: string[]): ColumnMeta[] => names.map(col);

const coords = (...pairs: Array<[number, number]>): SqlCoordinate[] =>
  pairs.map(([row, colIndex]) => ({ row, col: colIndex }));

const rect = (r1: number, r2: number, c1: number, c2: number): SqlCoordinate[] => {
  const result: SqlCoordinate[] = [];
  for (let row = r1; row <= r2; row += 1) {
    for (let colIndex = c1; colIndex <= c2; colIndex += 1) {
      result.push({ row, col: colIndex });
    }
  }
  return result;
};

describe("SQL literal encoding", () => {
  it("encodes NULL", () => {
    expect(formatSqlLiteral("postgres", nul)).toBe("NULL");
    expect(formatSqlLiteral("sqlite", nul)).toBe("NULL");
  });

  it("encodes booleans dialect-aware", () => {
    expect(formatSqlLiteral("postgres", bool(true))).toBe("TRUE");
    expect(formatSqlLiteral("postgres", bool(false))).toBe("FALSE");
    expect(formatSqlLiteral("sqlite", bool(true))).toBe("1");
    expect(formatSqlLiteral("sqlite", bool(false))).toBe("0");
  });

  it("preserves i64::MAX and i64::MIN as exact unquoted decimals", () => {
    expect(formatSqlLiteral("postgres", i64("9223372036854775807"))).toBe(
      "9223372036854775807",
    );
    expect(formatSqlLiteral("postgres", i64("-9223372036854775808"))).toBe(
      "-9223372036854775808",
    );
    expect(formatSqlLiteral("sqlite", i64("9007199254740993"))).toBe("9007199254740993");
  });

  it("encodes finite f64 values and rejects non-finite values", () => {
    expect(formatSqlLiteral("postgres", f64(3.5))).toBe("3.5");
    expect(formatSqlLiteral("sqlite", f64(-0))).toBe("-0");
    expect(() => formatSqlLiteral("postgres", f64(Number.NaN))).toThrow();
    expect(() => formatSqlLiteral("postgres", f64(Infinity))).toThrow();
  });

  it("escapes single quotes in text and empty strings", () => {
    expect(formatSqlLiteral("postgres", text("O'Reilly"))).toBe("'O''Reilly'");
    expect(formatSqlLiteral("sqlite", text("it's a 'test'"))).toBe(
      "'it''s a ''test'''",
    );
    expect(formatSqlLiteral("postgres", text(""))).toBe("''");
  });

  it("keeps raw JSON text without a JS object round-trip", () => {
    const raw = '{"id":9223372036854775807,"n":1.0,"quote":"it\'s"}';
    expect(formatSqlLiteral("postgres", json(raw))).toBe(
      '\'{"id":9223372036854775807,"n":1.0,"quote":"it\'\'s"}\'',
    );
    expect(formatSqlLiteral("sqlite", json(raw))).toBe(
      '\'{"id":9223372036854775807,"n":1.0,"quote":"it\'\'s"}\'',
    );
  });

  it("encodes bytes as dialect-specific hex literals", () => {
    expect(formatSqlLiteral("postgres", bytes("3q2+7w=="))).toBe("'\\xdeadbeef'::bytea");
    expect(formatSqlLiteral("sqlite", bytes("3q2+7w=="))).toBe("X'deadbeef'");
    expect(formatSqlLiteral("postgres", bytes(""))).toBe("'\\x'::bytea");
    expect(formatSqlLiteral("sqlite", bytes(""))).toBe("X''");
    expect(formatSqlLiteral("postgres", bytes("AQID"))).toBe("'\\x010203'::bytea");
  });
});

describe("table name formatting", () => {
  it("quotes plain, dotted, quoted, schema-object, and parts table names", () => {
    expect(formatSqlTableName("users")).toBe('"users"');
    expect(formatSqlTableName("public.users")).toBe('"public"."users"');
    expect(formatSqlTableName('"public"."users"')).toBe('"public"."users"');
    expect(formatSqlTableName({ schema: "public", name: "users" })).toBe(
      '"public"."users"',
    );
    expect(formatSqlTableName({ schema: null, name: "users" })).toBe('"users"');
    expect(formatSqlTableName(["public", "users"])).toBe('"public"."users"');
  });

  it("escapes embedded double quotes and falls back to table_name placeholder", () => {
    expect(formatSqlTableName('weird"table')).toBe('"weird""table"');
    expect(formatSqlTableName(null)).toBe('"table_name"');
    expect(formatSqlTableName(undefined)).toBe('"table_name"');
    expect(formatSqlTableName("")).toBe('"table_name"');
    expect(formatSqlTableName({ schema: "public", name: " " })).toBe('"table_name"');
  });
});

describe("SQL INSERT generators", () => {
  const table = { schema: "public", name: "widgets" };
  const columns = cols("id", "name", "note");
  const rows: CellValue[][] = [
    [i64("9223372036854775807"), text("O'Reilly"), nul],
    [i64("2"), text("second"), text("line")],
  ];

  it("emits one single-row INSERT per selected row", () => {
    expect(toSqlInsert("postgres", table, columns, rows, rect(0, 1, 0, 2))).toBe(
      [
        'INSERT INTO "public"."widgets" ("id", "name", "note") VALUES (9223372036854775807, \'O\'\'Reilly\', NULL);',
        'INSERT INTO "public"."widgets" ("id", "name", "note") VALUES (2, \'second\', \'line\');',
      ].join("\n"),
    );
  });

  it("emits only selected columns and rows", () => {
    expect(toSqlInsert("sqlite", "widgets", columns, rows, rect(1, 1, 1, 2))).toBe(
      'INSERT INTO "widgets" ("name", "note") VALUES (\'second\', \'line\');',
    );
  });

  it("falls back to the table_name placeholder when no table metadata is available", () => {
    expect(toSqlInsert("postgres", null, columns, rows, coords([0, 0]))).toBe(
      'INSERT INTO "table_name" ("id") VALUES (9223372036854775807);',
    );
  });

  it("emits one multi-row INSERT with a tuple per selected row", () => {
    expect(
      toSqlInsertMultiRow("postgres", table, columns, rows, rect(0, 1, 0, 2)),
    ).toBe(
      'INSERT INTO "public"."widgets" ("id", "name", "note") VALUES (9223372036854775807, \'O\'\'Reilly\', NULL), (2, \'second\', \'line\');',
    );
  });

  it("uses SQLite literals in multi-row inserts", () => {
    const extraRows: CellValue[][] = [
      [bool(true), bytes("3q2+7w==")],
      [bool(false), bytes("AQID")],
    ];
    expect(
      toSqlInsertMultiRow(
        "sqlite",
        "flags",
        cols("ok", "data"),
        extraRows,
        rect(0, 1, 0, 1),
      ),
    ).toBe(
      'INSERT INTO "flags" ("ok", "data") VALUES (1, X\'deadbeef\'), (0, X\'010203\');',
    );
  });

  it("returns an empty string when no cells are selected", () => {
    expect(toSqlInsert("postgres", table, columns, rows, [])).toBe("");
    expect(toSqlInsertMultiRow("postgres", table, columns, rows, [])).toBe("");
  });
});

describe("SQL UPDATE generator", () => {
  const columns = cols("id", "name", "note");
  const rows: CellValue[][] = [
    [i64("9223372036854775807"), text("O'Reilly"), nul],
    [i64("42"), text("second"), text("value")],
  ];

  it("uses primary key columns in WHERE and removes them from SET when other columns are selected", () => {
    expect(
      toSqlUpdate(
        "postgres",
        { schema: "public", name: "widgets" },
        columns,
        rows,
        rect(0, 1, 0, 2),
        ["id"],
      ),
    ).toBe(
      [
        'UPDATE "public"."widgets" SET "name" = \'O\'\'Reilly\', "note" = NULL WHERE "id" = 9223372036854775807;',
        'UPDATE "public"."widgets" SET "name" = \'second\', "note" = \'value\' WHERE "id" = 42;',
      ].join("\n"),
    );
  });

  it("keeps a selected primary key column in SET when it is the only selected column", () => {
    expect(
      toSqlUpdate("postgres", "widgets", columns, rows, coords([0, 0]), ["id"]),
    ).toBe(
      'UPDATE "widgets" SET "id" = 9223372036854775807 WHERE "id" = 9223372036854775807;',
    );
  });

  it("supports composite primary keys and SQLite literals", () => {
    const compositeCols = cols("a", "b", "value");
    const compositeRows: CellValue[][] = [[i64("1"), bool(true), text("x")]];
    expect(
      toSqlUpdate(
        "sqlite",
        "pairs",
        compositeCols,
        compositeRows,
        rect(0, 0, 0, 2),
        ["a", "b"],
      ),
    ).toBe(
      'UPDATE "pairs" SET "value" = \'x\' WHERE "a" = 1 AND "b" = 1;',
    );
  });

  it("uses IS NULL for NULL values in a primary key WHERE clause", () => {
    const nullablePkRows: CellValue[][] = [[nul, text("x")]];
    expect(
      toSqlUpdate(
        "postgres",
        "items",
        cols("key", "value"),
        nullablePkRows,
        rect(0, 0, 0, 1),
        ["key"],
      ),
    ).toBe('UPDATE "items" SET "value" = \'x\' WHERE "key" IS NULL;');
  });

  it("falls back to non-selected columns with a clear comment when PK metadata is unavailable", () => {
    expect(
      toSqlUpdate(
        "postgres",
        { schema: "public", name: "widgets" },
        columns,
        rows,
        coords([0, 1]),
      ),
    ).toBe(
      [
        "-- No primary key metadata available; matching on non-selected columns.",
        'UPDATE "public"."widgets" SET "name" = \'O\'\'Reilly\' WHERE "id" = 9223372036854775807 AND "note" IS NULL;',
      ].join("\n"),
    );
  });

  it("falls back to all columns with a clear comment when all columns are selected and PK is unknown", () => {
    expect(
      toSqlUpdate("sqlite", "widgets", columns, rows, rect(1, 1, 0, 2)),
    ).toBe(
      [
        "-- No primary key metadata available; matching on all columns.",
        'UPDATE "widgets" SET "id" = 42, "name" = \'second\', "note" = \'value\' WHERE "id" = 42 AND "name" = \'second\' AND "note" = \'value\';',
      ].join("\n"),
    );
  });

  it("falls back when the given primary key column is not present in the result", () => {
    const partialRows: CellValue[][] = [[text("O'Reilly"), nul]];
    expect(
      toSqlUpdate(
        "postgres",
        "widgets",
        cols("name", "note"),
        partialRows,
        rect(0, 0, 0, 1),
        ["id"],
      ),
    ).toBe(
      [
        "-- No primary key metadata available; matching on all columns.",
        'UPDATE "widgets" SET "name" = \'O\'\'Reilly\', "note" = NULL WHERE "name" = \'O\'\'Reilly\' AND "note" IS NULL;',
      ].join("\n"),
    );
  });
});

describe("SQL WHERE generator", () => {
  const columns = cols("id", "name", "note");
  const rows: CellValue[][] = [
    [i64("1"), text("O'Reilly"), nul],
    [i64("2"), text("other"), text("x")],
  ];

  it("matches one row with AND and renders NULL as IS NULL", () => {
    expect(
      toSqlWhere("postgres", "widgets", columns, rows, rect(0, 0, 0, 2)),
    ).toBe('"id" = 1 AND "name" = \'O\'\'Reilly\' AND "note" IS NULL');
  });

  it("joins multiple rows with OR and parenthesizes multi-column row predicates", () => {
    expect(
      toSqlWhere("postgres", "widgets", columns, rows, rect(0, 1, 0, 2)),
    ).toBe(
      '("id" = 1 AND "name" = \'O\'\'Reilly\' AND "note" IS NULL) OR ("id" = 2 AND "name" = \'other\' AND "note" = \'x\')',
    );
  });

  it("joins single-column row predicates with OR without extra parentheses", () => {
    expect(toSqlWhere("sqlite", "widgets", columns, rows, rect(0, 1, 1, 1))).toBe(
      '"name" = \'O\'\'Reilly\' OR "name" = \'other\'',
    );
  });

  it("uses exact i64 values and SQLite booleans", () => {
    const boolRows: CellValue[][] = [[i64("9223372036854775807"), bool(true)]];
    expect(
      toSqlWhere("sqlite", "flags", cols("id", "ok"), boolRows, rect(0, 0, 0, 1)),
    ).toBe('"id" = 9223372036854775807 AND "ok" = 1');
  });

  it("returns an empty string when no cells are selected", () => {
    expect(toSqlWhere("postgres", "widgets", columns, rows, [])).toBe("");
  });
});

describe("SQL IN (...) generator", () => {
  const columns = cols("id", "name");

  it("deduplicates values while preserving order without redundant outer parentheses", () => {
    const rows: CellValue[][] = [
      [i64("3"), text("a")],
      [i64("1"), text("b")],
      [i64("3"), text("c")],
      [i64("2"), text("d")],
      [i64("1"), text("e")],
    ];
    expect(
      toSqlInList("postgres", "items", columns, rows, rect(0, 4, 0, 0)),
    ).toBe('"id" IN (3, 1, 2)');
  });

  it("deduplicates text values with quotes and emits IS NULL alongside IN when NULL is present", () => {
    const rows: CellValue[][] = [
      [nul, nul],
      [text("O'Reilly"), nul],
      [text("O'Reilly"), nul],
      [text("other"), nul],
      [nul, nul],
    ];
    expect(
      toSqlInList("postgres", "items", columns, rows, rect(0, 4, 0, 0)),
    ).toBe('("id" IN (\'O\'\'Reilly\', \'other\') OR "id" IS NULL)');
  });

  it("emits only IS NULL when all selected values are NULL", () => {
    const rows: CellValue[][] = [[nul, text("a")], [nul, text("b")]];
    expect(toSqlInList("sqlite", "items", columns, rows, rect(0, 1, 0, 0))).toBe(
      '"id" IS NULL',
    );
  });

  it("keeps a single value as an IN list", () => {
    const rows: CellValue[][] = [[i64("9223372036854775807"), text("a")]];
    expect(toSqlInList("sqlite", "items", columns, rows, coords([0, 0]))).toBe(
      '"id" IN (9223372036854775807)',
    );
  });

  it("encodes booleans and bytes per dialect", () => {
    const rows: CellValue[][] = [
      [bool(true), bytes("3q2+7w==")],
      [bool(false), bytes("3q2+7w==")],
      [bool(true), bytes("3q2+7w==")],
    ];
    expect(toSqlInList("postgres", "t", cols("flag", "data"), rows, rect(0, 2, 0, 0))).toBe(
      '"flag" IN (TRUE, FALSE)',
    );
    expect(toSqlInList("sqlite", "t", cols("flag", "data"), rows, rect(0, 2, 0, 0))).toBe(
      '"flag" IN (1, 0)',
    );
    expect(
      toSqlInList("postgres", "t", cols("flag", "data"), rows, rect(0, 2, 1, 1)),
    ).toBe('"data" IN (\'\\xdeadbeef\'::bytea)');
    expect(
      toSqlInList("sqlite", "t", cols("flag", "data"), rows, rect(0, 2, 1, 1)),
    ).toBe('"data" IN (X\'deadbeef\')');
  });

  it("rejects multi-column selections", () => {
    const rows: CellValue[][] = [[i64("1"), i64("2")]];
    expect(() =>
      toSqlInList("postgres", "items", columns, rows, rect(0, 0, 0, 1)),
    ).toThrow(/single column/i);
  });

  it("returns an empty string when no cells are selected", () => {
    expect(toSqlInList("postgres", "items", columns, [], [])).toBe("");
  });
});

describe("dialect parity of selected coords input forms", () => {
  it("accepts coordinate tuples and rectangular row/column selections", () => {
    const rows: CellValue[][] = [
      [i64("1"), text("a")],
      [i64("2"), text("b")],
    ];
    const drivers: DbDriver[] = ["postgres", "sqlite"];
    for (const driver of drivers) {
      expect(
        toSqlInsertMultiRow(driver, "t", cols("id", "name"), rows, [
          [0, 0],
          [0, 1],
          [1, 0],
          [1, 1],
        ]),
      ).toBe(
        'INSERT INTO "t" ("id", "name") VALUES (1, \'a\'), (2, \'b\');',
      );
      expect(
        toSqlInsertMultiRow(driver, "t", cols("id", "name"), rows, {
          rows: [0, 1],
          columns: [0, 1],
        }),
      ).toBe(
        'INSERT INTO "t" ("id", "name") VALUES (1, \'a\'), (2, \'b\');',
      );
    }
  });

  it("ignores out-of-range and duplicate coordinates", () => {
    const rows: CellValue[][] = [[i64("1"), text("a")]];
    expect(
      toSqlInsert("postgres", "t", cols("id", "name"), rows, [
        { row: 0, col: 0 },
        { row: 0, col: 0 },
        { row: 9, col: 0 },
        { row: 0, col: 9 },
      ]),
    ).toBe('INSERT INTO "t" ("id") VALUES (1);');
  });
});

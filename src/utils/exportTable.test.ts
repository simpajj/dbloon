import { describe, expect, it } from "vitest";
import {
  buildTableExportQuery,
  exportFileBasename,
} from "./exportTable";

describe("table export SELECT builder", () => {
  it("quotes schema and table identifiers, including embedded quotes", () => {
    const result = buildTableExportQuery({
      schema: "analytics",
      table: 'odd"table',
      columns: ["id", "full name"],
    });
    expect(result.errors).toEqual([]);
    expect(result.sql).toBe(
      'SELECT "id", "full name"\nFROM "analytics"."odd""table"',
    );
  });

  it("omits the schema qualifier when no schema is supplied", () => {
    const result = buildTableExportQuery({
      schema: null,
      table: "users",
      columns: ["id"],
    });
    expect(result.sql).toBe('SELECT "id"\nFROM "users"');
  });

  it("exports a subset of columns in the requested order", () => {
    const result = buildTableExportQuery({
      schema: "public",
      table: "orders",
      columns: ["total", "id"],
    });
    expect(result.sql).toBe('SELECT "total", "id"\nFROM "public"."orders"');
  });

  it("appends a validated WHERE clause with or without the WHERE keyword", () => {
    const bare = buildTableExportQuery({
      schema: "public",
      table: "orders",
      columns: ["id"],
      where: "status = 'open' AND note <> 'a;b'",
    });
    expect(bare.errors).toEqual([]);
    expect(bare.sql).toBe(
      'SELECT "id"\nFROM "public"."orders"\nWHERE status = \'open\' AND note <> \'a;b\'',
    );

    const prefixed = buildTableExportQuery({
      schema: "public",
      table: "orders",
      columns: ["id"],
      where: "  where status = 'open'  ",
    });
    expect(prefixed.sql).toBe(
      'SELECT "id"\nFROM "public"."orders"\nWHERE status = \'open\'',
    );
  });

  it("appends optional ORDER BY and LIMIT clauses", () => {
    const result = buildTableExportQuery({
      schema: "main",
      table: "events",
      columns: ["id", "created_at"],
      where: "id > 10",
      orderBy: "order by created_at desc",
      limit: "LIMIT 500",
    });
    expect(result.errors).toEqual([]);
    expect(result.sql).toBe(
      'SELECT "id", "created_at"\nFROM "main"."events"\nWHERE id > 10\nORDER BY created_at desc\nLIMIT 500',
    );
  });

  it("omits blank optional clauses so all rows are exported with no cap", () => {
    const result = buildTableExportQuery({
      schema: "main",
      table: "events",
      columns: ["id"],
      where: "   ",
      orderBy: "",
      limit: "  ",
    });
    expect(result.errors).toEqual([]);
    expect(result.sql).toBe('SELECT "id"\nFROM "main"."events"');
  });

  it("rejects missing columns, bare keywords, semicolons, and invalid limits", () => {
    const noColumns = buildTableExportQuery({
      schema: null,
      table: "t",
      columns: [],
    });
    expect(noColumns.sql).toBeNull();
    expect(noColumns.errors).toEqual([
      { field: "columns", message: "Select at least one column to export." },
    ]);

    const badClauses = buildTableExportQuery({
      schema: null,
      table: "t",
      columns: ["a"],
      where: "WHERE",
      orderBy: "ORDER BY",
      limit: "LIMIT 10; DROP TABLE t",
    });
    expect(badClauses.sql).toBeNull();
    expect(badClauses.errors.map((error) => error.field)).toEqual([
      "where",
      "orderBy",
      "limit",
    ]);

    const injectedWhere = buildTableExportQuery({
      schema: null,
      table: "t",
      columns: ["a"],
      where: "1 = 1; SELECT 2",
    });
    expect(injectedWhere.sql).toBeNull();
    expect(injectedWhere.errors[0].field).toBe("where");

    const negativeLimit = buildTableExportQuery({
      schema: null,
      table: "t",
      columns: ["a"],
      limit: "-1",
    });
    expect(negativeLimit.sql).toBeNull();
    expect(negativeLimit.errors[0].field).toBe("limit");

    const unclosedComment = buildTableExportQuery({
      schema: null,
      table: "t",
      columns: ["a"],
      where: "a = 1 /* unclosed",
    });
    expect(unclosedComment.sql).toBeNull();
    expect(unclosedComment.errors[0].message).toContain("unclosed");
  });
});

describe("exportFileBasename", () => {
  it("extracts the file name from POSIX and Windows paths", () => {
    expect(exportFileBasename("/tmp/exports/users.csv")).toBe("users.csv");
    expect(exportFileBasename("C:\\Users\\me\\orders.jsonl")).toBe("orders.jsonl");
    expect(exportFileBasename("plain.json")).toBe("plain.json");
  });
});

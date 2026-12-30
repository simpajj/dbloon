import { describe, expect, it } from "vitest";
import {
  autoMapColumns,
  buildColumnMappings,
  canUseFastCopy,
  importFileBasename,
  inferImportFormat,
  mappedPreviewColumns,
  mappedPreviewRows,
} from "./importTable";

const targetColumns = [
  { name: "id", typeName: "integer" },
  { name: "Full_Name", typeName: "text" },
  { name: "email", typeName: "text" },
];

describe("import table helpers", () => {
  it("infers formats from extensions", () => {
    expect(inferImportFormat("/tmp/a.CSV")).toBe("csv");
    expect(inferImportFormat("/tmp/a.json")).toBe("json");
    expect(inferImportFormat("/tmp/a.jsonl")).toBe("jsonl");
    expect(inferImportFormat("/tmp/a.ndjson")).toBe("jsonl");
    expect(inferImportFormat("/tmp/a.txt")).toBeNull();
    expect(importFileBasename("/tmp/dir/a.csv")).toBe("a.csv");
  });

  it("auto-maps case-insensitively and skips unmatched fields", () => {
    const mapping = autoMapColumns(
      ["ID", "full_name", "missing", "id"],
      targetColumns,
    );
    expect(mapping).toEqual({
      0: "id",
      1: "Full_Name",
      2: null,
      3: null,
    });
  });

  it("builds mappings and projected preview rows for mapped columns", () => {
    const mapping = { 0: "id", 1: "Full_Name", 2: null };
    expect(buildColumnMappings(["id", "name", "skip"], mapping)).toEqual([
      { sourceIndex: 0, sourceName: "id", targetColumn: "id" },
      { sourceIndex: 1, sourceName: "name", targetColumn: "Full_Name" },
      { sourceIndex: 2, sourceName: "skip", targetColumn: null },
    ]);
    const columns = mappedPreviewColumns(
      ["id", "name", "skip"],
      mapping,
      targetColumns.map((column) => ({ ...column, typeOid: null, nullable: null, primaryKey: false })),
    );
    expect(columns).toEqual([
      { sourceIndex: 0, sourceName: "id", targetColumn: "id", targetType: "integer" },
      {
        sourceIndex: 1,
        sourceName: "name",
        targetColumn: "Full_Name",
        targetType: "text",
      },
    ]);
    expect(
      mappedPreviewRows(
        [
          ["1", "Ada", "x"],
          ["2", null, "y"],
        ],
        columns,
      ),
    ).toEqual([
      ["1", "Ada"],
      ["2", null],
    ]);
  });

  it("only enables fast COPY for PostgreSQL CSV rollback imports", () => {
    expect(canUseFastCopy("postgres", "csv", "rollback")).toBe(true);
    expect(canUseFastCopy("postgres", "csv", "skip")).toBe(false);
    expect(canUseFastCopy("postgres", "json", "rollback")).toBe(false);
    expect(canUseFastCopy("sqlite", "csv", "rollback")).toBe(false);
  });
});

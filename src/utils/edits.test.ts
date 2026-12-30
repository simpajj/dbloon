import { describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta, QueryBatch } from "../bindings";
import type { StagedEdit } from "../types/ui";
import type { StagedInsertRow } from "../types/ui";
import {
  applyEditsToBatches,
  buildBatchPlan,
  buildDuplicateRowValues,
  buildUpdatePlan,
  cellEditorKind,
  cellValuesEqual,
  countStagedChanges,
  editKey,
  hasStagedChanges,
  parseEditorValue,
  revertEditInMap,
  revertRowInMap,
  stageEditInMap,
  type UpdateTarget,
} from "./edits";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });
const json = (value: string): CellValue => ({ type: "json", value });
const col = (name: string, primaryKey = false, typeName = "text"): ColumnMeta => ({
  name,
  typeName,
  typeOid: null,
  nullable: true,
  primaryKey,
});

describe("staged edit map operations", () => {
  it("stages, updates, and reverts to original by removing the edit", () => {
    const original = text("old");
    let edits: Record<string, StagedEdit> = {};
    edits = stageEditInMap(edits, 1, 2, original, text("new"));
    expect(edits[editKey(1, 2)]).toMatchObject({
      rowIndex: 1,
      columnIndex: 2,
      original,
      value: text("new"),
    });

    const same = stageEditInMap(edits, 1, 2, original, text("old"));
    expect(Object.keys(same)).toHaveLength(0);

    edits = stageEditInMap(edits, 2, 2, original, text("row-two"));
    edits = revertEditInMap(edits, 1, 2);
    expect(Object.keys(edits)).toEqual([editKey(2, 2)]);

    edits = stageEditInMap(edits, 2, 3, text("x"), text("y"));
    edits = revertRowInMap(edits, 2);
    expect(Object.keys(edits)).toHaveLength(0);
  });

  it("compares CellValue payloads losslessly", () => {
    expect(cellValuesEqual({ type: "null" }, { type: "null" })).toBe(true);
    expect(cellValuesEqual(i64("9223372036854775807"), i64("9223372036854775807"))).toBe(true);
    expect(cellValuesEqual(i64("9223372036854775807"), i64("9223372036854775806"))).toBe(false);
    expect(cellValuesEqual(text("a"), json("a"))).toBe(false);
    expect(cellValuesEqual({ type: "bool", value: true }, { type: "bool", value: true })).toBe(true);
  });

  it("applies committed edits across batch boundaries and leaves untouched batches intact", () => {
    const batches: QueryBatch[] = [
      {
        queryId: "q",
        batchIndex: 0,
        rows: [
          [i64("1"), text("a")],
          [i64("2"), text("b")],
        ],
      },
      {
        queryId: "q",
        batchIndex: 1,
        rows: [[i64("3"), text("c")]],
      },
    ];
    const edits: Record<string, StagedEdit> = {
      [editKey(1, 1)]: {
        rowIndex: 1,
        columnIndex: 1,
        original: text("b"),
        value: text("B-new"),
      },
      [editKey(2, 0)]: {
        rowIndex: 2,
        columnIndex: 0,
        original: i64("3"),
        value: i64("9223372036854775807"),
      },
    };
    const next = applyEditsToBatches(batches, edits);
    expect(next).not.toBe(batches);
    expect(next[0].rows[1][1]).toEqual(text("B-new"));
    expect(next[1].rows[0][0]).toEqual(i64("9223372036854775807"));
    expect(next[0].rows[0]).toBe(batches[0].rows[0]);
  });

  it("builds duplicate rows with non-PK values copied and PKs left DEFAULT", () => {
    const source = [i64("1"), text("a@example.com"), { type: "null" }, text("keep")] as CellValue[];
    expect(buildDuplicateRowValues(source, 4, [0])).toEqual([
      null,
      text("a@example.com"),
      { type: "null" },
      text("keep"),
    ]);
    expect(buildDuplicateRowValues(source, 4, [0, 1])).toEqual([
      null,
      null,
      { type: "null" },
      text("keep"),
    ]);
  });

  it("counts and detects staged inserts, edits, and deletes", () => {
    const empty = { edits: {}, stagedInserts: [], stagedDeletes: [] };
    expect(hasStagedChanges(empty)).toBe(false);
    expect(countStagedChanges(empty)).toEqual({
      insertCount: 0,
      updateCount: 0,
      deleteCount: 0,
    });
    const changes = {
      edits: {
        [editKey(0, 1)]: {
          rowIndex: 0,
          columnIndex: 1,
          original: text("a"),
          value: text("b"),
        },
        [editKey(0, 2)]: {
          rowIndex: 0,
          columnIndex: 2,
          original: text("c"),
          value: text("d"),
        },
      },
      stagedInserts: [{ id: "draft-1", values: [null] }],
      stagedDeletes: [1],
    };
    expect(hasStagedChanges(changes)).toBe(true);
    expect(countStagedChanges(changes)).toEqual({
      insertCount: 1,
      updateCount: 1,
      deleteCount: 1,
    });
  });
});

describe("editor parsing", () => {
  it("preserves 64-bit integer precision and rejects out-of-range values", () => {
    const max = parseEditorValue("integer", false, "9223372036854775807", false);
    expect(max).toEqual({ ok: true, value: i64("9223372036854775807") });

    const min = parseEditorValue("integer", false, "-9223372036854775808", false);
    expect(min).toEqual({ ok: true, value: i64("-9223372036854775808") });

    const normalized = parseEditorValue("integer", false, "+00042", false);
    expect(normalized).toEqual({ ok: true, value: i64("42") });

    expect(parseEditorValue("integer", false, "9223372036854775808", false).ok).toBe(false);
    expect(parseEditorValue("integer", false, "1.5", false).ok).toBe(false);
    expect(parseEditorValue("integer", false, "abc", false).ok).toBe(false);
  });

  it("keeps exact decimal text and raw JSON without Number() round-trips", () => {
    const decimal = parseEditorValue(
      "decimal",
      false,
      "12345678901234567890.0001",
      false,
    );
    expect(decimal).toEqual({
      ok: true,
      value: text("12345678901234567890.0001"),
    });
    expect(parseEditorValue("decimal", false, "1e999999", false).ok).toBe(true);
    expect(parseEditorValue("decimal", false, "abc", false).ok).toBe(false);

    const rawJson = '{ "id": 9223372036854775807, "nested": {"x": 1} }';
    const parsedJson = parseEditorValue("json", false, rawJson, false);
    expect(parsedJson).toEqual({ ok: true, value: json(rawJson) });
    expect(parseEditorValue("json", false, "{not json", false).ok).toBe(false);
  });

  it("handles NULL, booleans, finite numbers, and read-only bytes", () => {
    expect(parseEditorValue("integer", true, "nonsense", false)).toEqual({
      ok: true,
      value: { type: "null" },
    });
    expect(parseEditorValue("bool", false, "", true)).toEqual({
      ok: true,
      value: { type: "bool", value: true },
    });
    expect(parseEditorValue("number", false, "3.5", false)).toEqual({
      ok: true,
      value: { type: "f64", value: 3.5 },
    });
    expect(parseEditorValue("number", false, "Infinity", false).ok).toBe(false);
    expect(parseEditorValue("number", false, "NaN", false).ok).toBe(false);
    expect(parseEditorValue("text", false, "", false)).toEqual({
      ok: true,
      value: text(""),
    });
    expect(parseEditorValue("bytes", false, "AAAA", false).ok).toBe(false);
  });

  it("chooses editor kinds from cell values and declared types for NULLs", () => {
    expect(cellEditorKind({ type: "bool", value: true }, col("x"))).toBe("bool");
    expect(cellEditorKind(i64("1"), col("x", false, "text"))).toBe("integer");
    expect(cellEditorKind({ type: "f64", value: 1.5 }, col("x"))).toBe("number");
    expect(cellEditorKind(json("{}"), col("x"))).toBe("json");
    expect(cellEditorKind({ type: "bytes", value: "AA==" }, col("x"))).toBe("bytes");
    expect(cellEditorKind(text("1.25"), col("amount", false, "numeric(10,2)"))).toBe(
      "decimal",
    );
    expect(cellEditorKind({ type: "null" }, col("flag", false, "boolean"))).toBe("bool");
    expect(cellEditorKind({ type: "null" }, col("id", false, "bigint"))).toBe("integer");
    expect(cellEditorKind({ type: "null" }, col("payload", false, "jsonb"))).toBe("json");
    expect(cellEditorKind({ type: "null" }, col("raw", false, "bytea"))).toBe("bytes");
    expect(cellEditorKind({ type: "null" }, col("name", false, "TEXT"))).toBe("text");
  });
});

describe("update plan / SQL diff preview", () => {
  const target: UpdateTarget = {
    schema: "public",
    table: "users",
    sourceColumns: ["id", "email", "name"],
    pkColumns: ["id"],
    pkResultIndices: [0],
  };

  it("groups edits per row, uses bound placeholders, and keeps the original PK for WHERE", () => {
    const rows: CellValue[][] = [
      [i64("9223372036854775807"), text("old@example.com"), text("Old Name")],
      [i64("2"), text("two@example.com"), text("Two")],
    ];
    const edits: Record<string, StagedEdit> = {
      [editKey(0, 2)]: {
        rowIndex: 0,
        columnIndex: 2,
        original: text("Old Name"),
        value: text("New Name"),
      },
      [editKey(0, 1)]: {
        rowIndex: 0,
        columnIndex: 1,
        original: text("old@example.com"),
        value: text("new@example.com"),
      },
      // Editing the PK itself must still target the original committed PK.
      [editKey(0, 0)]: {
        rowIndex: 0,
        columnIndex: 0,
        original: i64("9223372036854775807"),
        value: i64("999"),
      },
      [editKey(1, 1)]: {
        rowIndex: 1,
        columnIndex: 1,
        original: text("two@example.com"),
        value: { type: "null" },
      },
    };
    const result = buildUpdatePlan("conn-1", target, edits, rows, "postgres");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { plan } = result;
    expect(plan.assignmentCount).toBe(4);
    expect(plan.request).toEqual({
      connectionId: "conn-1",
      databaseName: null,
      schema: "public",
      table: "users",
      pkColumns: ["id"],
      rows: [
        {
          pkValues: [i64("9223372036854775807")],
          assignments: [
            { column: "id", value: i64("999") },
            { column: "email", value: text("new@example.com") },
            { column: "name", value: text("New Name") },
          ],
        },
        {
          pkValues: [i64("2")],
          assignments: [{ column: "email", value: { type: "null" } }],
        },
      ],
      inserts: [],
      deletes: [],
    });
    expect(plan.statements).toHaveLength(2);
    expect(plan.statements[0].sql).toBe(
      'UPDATE "public"."users" SET "id" = $1, "email" = $2, "name" = $3 WHERE "id" = $4',
    );
    expect(plan.statements[0].params.map((parameter) => [parameter.placeholder, parameter.role])).toEqual([
      ["$1", "value"],
      ["$2", "value"],
      ["$3", "value"],
      ["$4", "pk"],
    ]);
    expect(plan.statements[0].params[3].value).toEqual(i64("9223372036854775807"));
    expect(plan.statements[1].sql).toBe(
      'UPDATE "public"."users" SET "email" = $1 WHERE "id" = $2',
    );
    expect(plan.statements[1].params[0].value).toEqual({ type: "null" });
    expect(plan.statements[1].params[1].value).toEqual(i64("2"));
  });

  it("uses SQLite placeholders and quotes table/column identifiers", () => {
    const sqliteTarget: UpdateTarget = {
      schema: null,
      table: 'weird"table',
      sourceColumns: ["id", "note"],
      pkColumns: ["id"],
      pkResultIndices: [0],
    };
    const rows: CellValue[][] = [[i64("1"), text("before")]];
    const edits: Record<string, StagedEdit> = {
      [editKey(0, 1)]: {
        rowIndex: 0,
        columnIndex: 1,
        original: text("before"),
        value: text("after"),
      },
    };
    const result = buildUpdatePlan("conn-sqlite", sqliteTarget, edits, rows, "sqlite");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.statements[0].sql).toBe(
      'UPDATE "weird""table" SET "note" = ?1 WHERE "id" = ?2',
    );
    expect(result.plan.request.schema).toBe(null);
    expect(result.plan.statements[0].params.map((parameter) => parameter.placeholder)).toEqual([
      "?1",
      "?2",
    ]);
  });

  it("builds mixed INSERT / UPDATE / DELETE preview with DEFAULT columns omitted", () => {
    const rows: CellValue[][] = [
      [i64("1"), text("a@example.com"), text("A")],
      [i64("2"), text("b@example.com"), text("B")],
    ];
    const edits: Record<string, StagedEdit> = {
      [editKey(0, 2)]: {
        rowIndex: 0,
        columnIndex: 2,
        original: text("A"),
        value: text("A2"),
      },
      // An edit on a deleted row is ignored.
      [editKey(1, 2)]: {
        rowIndex: 1,
        columnIndex: 2,
        original: text("B"),
        value: text("ignored"),
      },
    };
    const stagedInserts: StagedInsertRow[] = [
      { id: "draft-1", values: [null, text("new@example.com"), null] },
      { id: "draft-2", values: [null, null, null] },
    ];
    const result = buildBatchPlan(
      "conn-1",
      target,
      { edits, stagedInserts, stagedDeletes: [1] },
      rows,
      "postgres",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { plan } = result;
    expect(plan.insertCount).toBe(2);
    expect(plan.updateCount).toBe(1);
    expect(plan.deleteCount).toBe(1);
    expect(plan.request).toEqual({
      connectionId: "conn-1",
      databaseName: null,
      schema: "public",
      table: "users",
      pkColumns: ["id"],
      rows: [
        {
          pkValues: [i64("1")],
          assignments: [{ column: "name", value: text("A2") }],
        },
      ],
      inserts: [
        { values: [{ column: "email", value: text("new@example.com") }] },
        { values: [] },
      ],
      deletes: [{ pkValues: [i64("2")] }],
    });
    expect(plan.statements.map((statement) => statement.kind)).toEqual([
      "update",
      "insert",
      "insert",
      "delete",
    ]);
    expect(plan.statements[0].sql).toBe(
      'UPDATE "public"."users" SET "name" = $1 WHERE "id" = $2',
    );
    expect(plan.statements[1].sql).toBe(
      'INSERT INTO "public"."users" ("email") VALUES ($1)',
    );
    expect(plan.statements[1].params).toEqual([
      {
        placeholder: "$1",
        column: "email",
        role: "insert",
        value: text("new@example.com"),
      },
    ]);
    expect(plan.statements[2].sql).toBe(
      'INSERT INTO "public"."users" DEFAULT VALUES',
    );
    expect(plan.statements[2].params).toEqual([]);
    expect(plan.statements[3].sql).toBe(
      'DELETE FROM "public"."users" WHERE "id" = $1',
    );
    expect(
      plan.statements[3].params.map((parameter) => [
        parameter.placeholder,
        parameter.column,
        parameter.role,
        parameter.value,
      ]),
    ).toEqual([["$1", "id", "pk", i64("2")]]);
  });

  it("uses SQLite placeholders for mixed insert and delete previews", () => {
    const sqliteTarget: UpdateTarget = {
      schema: null,
      table: "users",
      sourceColumns: ["id", "email", "name"],
      pkColumns: ["id"],
      pkResultIndices: [0],
    };
    const rows: CellValue[][] = [[i64("1"), text("a@example.com"), text("A")]];
    const result = buildBatchPlan(
      "conn-sqlite",
      sqliteTarget,
      {
        edits: {},
        stagedInserts: [
          { id: "draft-1", values: [null, text("new@example.com"), text("New")] },
        ],
        stagedDeletes: [0],
      },
      rows,
      "sqlite",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.statements.map((statement) => statement.sql)).toEqual([
      'INSERT INTO "users" ("email", "name") VALUES (?1, ?2)',
      'DELETE FROM "users" WHERE "id" = ?1',
    ]);
    expect(
      result.plan.statements
        .flatMap((statement) => statement.params)
        .map((parameter) => parameter.placeholder),
    ).toEqual(["?1", "?2", "?1"]);
  });

  it("returns an error when there are no staged changes or a change points to a missing row", () => {
    expect(buildUpdatePlan("c", target, {}, [], "postgres").ok).toBe(false);
    expect(
      buildBatchPlan(
        "c",
        target,
        { edits: {}, stagedInserts: [], stagedDeletes: [] },
        [],
        "postgres",
      ).ok,
    ).toBe(false);
    const orphan: Record<string, StagedEdit> = {
      [editKey(5, 1)]: {
        rowIndex: 5,
        columnIndex: 1,
        original: text("a"),
        value: text("b"),
      },
    };
    expect(buildUpdatePlan("c", target, orphan, [], "postgres").ok).toBe(false);
    expect(
      buildBatchPlan(
        "c",
        target,
        { edits: {}, stagedInserts: [], stagedDeletes: [9] },
        [],
        "postgres",
      ).ok,
    ).toBe(false);
  });
});

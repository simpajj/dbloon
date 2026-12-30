import { describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta } from "../bindings";
import { diffResultRows, serializeCellValue } from "./rowDiff";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });
const nullValue: CellValue = { type: "null" };

function col(
  name: string,
  primaryKey = false,
  typeName = "text",
): ColumnMeta {
  return { name, typeName, typeOid: null, nullable: true, primaryKey };
}

describe("diffResultRows keyed matching", () => {
  const prevColumns = [col("id", true, "int8"), col("name"), col("status")];
  const nextColumns = [col("id", true, "int8"), col("name"), col("status")];

  it("matches reordered rows by primary key and flags changed cells at next indices", () => {
    const prevRows: CellValue[][] = [
      [i64("1"), text("alpha"), text("open")],
      [i64("2"), text("beta"), text("open")],
      [i64("3"), text("gamma"), text("done")],
    ];
    const nextRows: CellValue[][] = [
      [i64("3"), text("gamma"), text("done")],
      [i64("1"), text("alpha-updated"), text("open")],
      [i64("2"), text("beta"), text("closed")],
    ];

    const diff = diffResultRows(prevColumns, prevRows, nextColumns, nextRows, [0]);
    expect(diff.addedRows.size).toBe(0);
    expect(diff.removedCount).toBe(0);
    expect(Array.from(diff.changedCells).sort()).toEqual(["1:1", "2:2"]);
  });

  it("uses composite primary keys and reports added/removed rows", () => {
    const columns = [col("tenant_id", true, "int8"), col("id", true, "int8"), col("total")];
    const prevRows: CellValue[][] = [
      [i64("1"), i64("10"), text("5.00")],
      [i64("1"), i64("11"), text("6.00")],
    ];
    const nextRows: CellValue[][] = [
      [i64("1"), i64("10"), text("5.00")],
      [i64("1"), i64("12"), text("7.00")],
      [i64("2"), i64("10"), text("8.00")],
    ];

    const diff = diffResultRows(columns, prevRows, columns, nextRows, {
      pkColumns: ["tenant_id", "id"],
    });
    expect(Array.from(diff.addedRows)).toEqual([1, 2]);
    expect(diff.removedCount).toBe(1);
    expect(diff.changedCells.size).toBe(0);
  });

  it("compares i64 primary keys and values without Number() coercion", () => {
    const columns = [col("id", true, "int8"), col("value", false, "int8")];
    const prevRows: CellValue[][] = [
      [i64("9007199254740992"), i64("9007199254740993")],
      [i64("9223372036854775807"), i64("-9223372036854775808")],
    ];
    const nextRows: CellValue[][] = [
      [i64("9007199254740993"), i64("9007199254740993")],
      [i64("9223372036854775807"), i64("-9223372036854775807")],
    ];

    // The two distinct keys beyond Number.MAX_SAFE_INTEGER must stay distinct.
    expect(serializeCellValue(i64("9007199254740992"))).not.toBe(
      serializeCellValue(i64("9007199254740993")),
    );

    const diff = diffResultRows(columns, prevRows, columns, nextRows, [0]);
    expect(Array.from(diff.addedRows)).toEqual([0]);
    expect(diff.removedCount).toBe(1);
    // Row 1 (max i64) matched, and only its second i64 cell changed.
    expect(Array.from(diff.changedCells)).toEqual(["1:1"]);
  });

  it("compares values tagged by CellValue type", () => {
    const columns = [col("id", true), col("value")];
    const prevRows: CellValue[][] = [
      [i64("1"), text("1")],
      [i64("2"), nullValue],
    ];
    const nextRows: CellValue[][] = [
      [i64("1"), i64("1")],
      [i64("2"), text("")],
    ];

    const diff = diffResultRows(columns, prevRows, columns, nextRows, [0]);
    expect(Array.from(diff.changedCells).sort()).toEqual(["0:1", "1:1"]);
  });
});

describe("diffResultRows positional fallback", () => {
  const columns = [col("a"), col("b")];

  it("matches by row index when no primary key is available", () => {
    const prevRows: CellValue[][] = [
      [i64("1"), text("one")],
      [i64("2"), text("two")],
      [i64("3"), text("three")],
    ];
    const nextRows: CellValue[][] = [
      [i64("1"), text("one")],
      [i64("2"), text("TWO")],
    ];

    const diff = diffResultRows(columns, prevRows, columns, nextRows);
    expect(Array.from(diff.changedCells)).toEqual(["1:1"]);
    expect(diff.addedRows.size).toBe(0);
    expect(diff.removedCount).toBe(1);
  });

  it("reports appended rows positionally and unchanged snapshots cleanly", () => {
    const prevRows: CellValue[][] = [[i64("1"), text("one")]];
    const nextRows: CellValue[][] = [
      [i64("1"), text("one")],
      [i64("2"), text("two")],
      [i64("3"), text("three")],
    ];

    const appended = diffResultRows(columns, prevRows, columns, nextRows);
    expect(appended.changedCells.size).toBe(0);
    expect(Array.from(appended.addedRows)).toEqual([1, 2]);
    expect(appended.removedCount).toBe(0);

    const unchanged = diffResultRows(columns, nextRows, columns, nextRows);
    expect(unchanged.changedCells.size).toBe(0);
    expect(unchanged.addedRows.size).toBe(0);
    expect(unchanged.removedCount).toBe(0);
  });

  it("does not positionally match when column names or order differ", () => {
    const nextColumns = [col("b"), col("a")];
    const prevRows: CellValue[][] = [[i64("1"), text("one")]];
    const nextRows: CellValue[][] = [[text("one"), i64("1")]];

    const diff = diffResultRows(columns, prevRows, nextColumns, nextRows);
    expect(diff.changedCells.size).toBe(0);
    expect(Array.from(diff.addedRows)).toEqual([0]);
    expect(diff.removedCount).toBe(1);
  });
});

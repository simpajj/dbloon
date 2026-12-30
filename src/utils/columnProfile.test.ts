import { describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta } from "../bindings";
import {
  PROFILE_MAX_KEY_LENGTH,
  createColumnProfileCache,
  filterRowIndices,
  getCachedColumnProfile,
  matchesLocalFilters,
  profileCellArray,
  profileColumn,
  type LocalFilter,
} from "./columnProfile";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const f64 = (value: number): CellValue => ({ type: "f64", value });
const text = (value: string): CellValue => ({ type: "text", value });
const bool = (value: boolean): CellValue => ({ type: "bool", value });
const bytes = (value: string): CellValue => ({ type: "bytes", value });
const nullCell: CellValue = { type: "null" };

function column(name: string, typeName: string): ColumnMeta {
  return {
    name,
    typeName,
    typeOid: null,
    nullable: true,
    primaryKey: false,
  };
}

describe("column profiling", () => {
  it("computes NULL percentage, distinct count, and top values with percentages", () => {
    const rows: CellValue[][] = [
      [nullCell],
      [text("failed")],
      [text("failed")],
      [text("ok")],
    ];
    const profile = profileColumn(column("status", "text"), rows, 0);

    expect(profile.totalCount).toBe(4);
    expect(profile.nullCount).toBe(1);
    expect(profile.nullPercent).toBe(25);
    expect(profile.distinctCount).toBe(2);
    expect(profile.nullBucket).toMatchObject({
      label: "NULL",
      count: 1,
      percent: 25,
    });
    expect(profile.topValues).toEqual([
      expect.objectContaining({
        label: "failed",
        count: 2,
        percent: 50,
      }),
      expect.objectContaining({
        label: "ok",
        count: 1,
        percent: 25,
      }),
    ]);
  });

  it("orders i64 min/max and histogram bounds via BigInt, not string or Number", () => {
    const rows: CellValue[][] = [
      [i64("10")],
      [i64("9")],
      [i64("-2")],
      [i64("-9223372036854775808")],
      [i64("9223372036854775807")],
    ];
    const profile = profileColumn(column("id", "int8"), rows, 0);

    expect(profile.min).toEqual(i64("-9223372036854775808"));
    expect(profile.max).toEqual(i64("9223372036854775807"));
    expect(profile.numeric).not.toBeNull();
    expect(profile.numeric?.kind).toBe("i64");
    expect(profile.numeric?.min).toEqual(i64("-9223372036854775808"));
    expect(profile.numeric?.max).toEqual(i64("9223372036854775807"));
    const histogram = profile.numeric?.histogram ?? [];
    expect(histogram).toHaveLength(8);
    expect(histogram[0].from).toEqual(i64("-9223372036854775808"));
    expect(histogram[histogram.length - 1].to).toEqual(
      i64("9223372036854775807"),
    );
    expect(histogram.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(5);
  });

  it("computes the top 5 most frequent values in descending count order", () => {
    const values = [
      ...Array.from({ length: 5 }, () => text("a")),
      ...Array.from({ length: 4 }, () => text("b")),
      ...Array.from({ length: 3 }, () => text("c")),
      ...Array.from({ length: 2 }, () => text("d")),
      text("e"),
      text("f"),
    ];
    const profile = profileColumn(
      column("category", "text"),
      values.map((cell) => [cell]),
      0,
    );

    expect(profile.distinctCount).toBe(6);
    expect(profile.topValues.map((bucket) => bucket.label)).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
    ]);
    expect(profile.topValues.map((bucket) => bucket.count)).toEqual([
      5, 4, 3, 2, 1,
    ]);
    expect(profile.topValues[0].percent).toBeCloseTo((5 / 16) * 100);
    expect(profile.topValues[4].percent).toBeCloseTo((1 / 16) * 100);
  });

  it("skips bytes and oversized text/json values from top values without exceeding key caps", () => {
    const bigA = `${"a".repeat(PROFILE_MAX_KEY_LENGTH + 200)}-one`;
    const bigB = `${"a".repeat(PROFILE_MAX_KEY_LENGTH + 200)}-two`;
    const rows: CellValue[][] = [
      [text("short")],
      [text(bigA)],
      [text(bigB)],
      [text("short")],
    ];
    const profile = profileColumn(column("payload", "text"), rows, 0);

    expect(profile.totalCount).toBe(4);
    expect(profile.distinctCount).toBe(3);
    expect(profile.topValues).toHaveLength(1);
    expect(profile.topValues[0]).toMatchObject({
      label: "short",
      count: 2,
    });
    expect(profile.topValues[0].value).toEqual(text("short"));
    expect(profile.skippedTopValueCount).toBe(2);
    expect(
      profile.topValues.every(
        (bucket) =>
          bucket.value.type !== "text" ||
          bucket.value.value.length <= PROFILE_MAX_KEY_LENGTH,
      ),
    ).toBe(true);

    const binaryProfile = profileCellArray(column("blob", "bytea"), [
      bytes("AQID"),
      bytes("BAUG"),
      bytes("AQID"),
    ]);
    expect(binaryProfile.distinctCount).toBe(2);
    expect(binaryProfile.topValues).toEqual([]);
    expect(binaryProfile.skippedTopValueCount).toBe(3);
  });

  it("profiles bool, float, and low-cardinality numeric columns", () => {
    const boolProfile = profileColumn(
      column("active", "bool"),
      [[bool(true)], [bool(false)], [bool(true)], [nullCell]],
      0,
    );
    expect(boolProfile.topValues.map((bucket) => bucket.label)).toEqual([
      "true",
      "false",
    ]);
    expect(boolProfile.topValues[0].count).toBe(2);

    const floatProfile = profileColumn(
      column("score", "float8"),
      [[f64(1.5)], [f64(2.5)], [f64(3.5)], [nullCell]],
      0,
    );
    expect(floatProfile.numeric?.kind).toBe("f64");
    expect(floatProfile.numeric?.min).toEqual(f64(1.5));
    expect(floatProfile.numeric?.max).toEqual(f64(3.5));
    expect(
      floatProfile.numeric?.histogram.reduce(
        (sum, bucket) => sum + bucket.count,
        0,
      ),
    ).toBe(3);

    const lowCardNumeric = profileColumn(
      column("code", "int4"),
      [[i64("1")], [i64("1")], [i64("2")]],
      0,
    );
    expect(lowCardNumeric.numeric?.kind).toBe("i64");
    expect(lowCardNumeric.topValues.map((bucket) => bucket.value)).toEqual([
      i64("1"),
      i64("2"),
    ]);
  });

  it("caches profiles per resultVersion and columnIndex until the version changes", () => {
    const cache = createColumnProfileCache();
    const rows: CellValue[][] = [[text("a")], [text("b")]];
    let computeCount = 0;
    const compute = () => {
      computeCount += 1;
      return profileColumn(column("value", "text"), rows, 0);
    };

    const first = getCachedColumnProfile(cache, "v1", 0, compute);
    const second = getCachedColumnProfile(cache, "v1", 0, compute);
    expect(second).toBe(first);
    expect(computeCount).toBe(1);

    getCachedColumnProfile(cache, "v1", 1, () => {
      computeCount += 1;
      return profileColumn(column("other", "text"), rows, 0);
    });
    expect(computeCount).toBe(2);

    const third = getCachedColumnProfile(cache, "v2", 0, compute);
    expect(third).not.toBe(first);
    expect(computeCount).toBe(3);
  });

  it("applies local filters across loaded rows with AND semantics and NULL support", () => {
    const rows: CellValue[][] = [
      [text("active"), i64("1")],
      [text("failed"), i64("2")],
      [nullCell, i64("3")],
      [text("failed"), nullCell],
    ];
    const failed: LocalFilter = {
      columnIndex: 0,
      columnName: "status",
      value: text("failed"),
    };
    const idTwo: LocalFilter = {
      columnIndex: 1,
      columnName: "id",
      value: i64("2"),
    };
    const nullStatus: LocalFilter = {
      columnIndex: 0,
      columnName: "status",
      value: nullCell,
    };

    expect(filterRowIndices(rows, [])).toEqual([0, 1, 2, 3]);
    expect(filterRowIndices(rows, [failed])).toEqual([1, 3]);
    expect(filterRowIndices(rows, [failed, idTwo])).toEqual([1]);
    expect(filterRowIndices(rows, [nullStatus])).toEqual([2]);
    expect(filterRowIndices(rows, [failed, nullStatus])).toEqual([]);
    expect(matchesLocalFilters(rows[3], [failed])).toBe(true);
    expect(
      matchesLocalFilters(rows[1], [
        { columnIndex: 1, columnName: "id", value: f64(2) },
      ]),
    ).toBe(false);
  });
});

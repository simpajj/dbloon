import { describe, expect, it } from "vitest";
import type { CellValue } from "../bindings";
import {
  base64DecodedLength,
  cellCopyText,
  cellToJsonLiteral,
  compareCells,
  compareI64Strings,
  formatCellValue,
  isNullCell,
  serializeRows,
  toCSV,
  toJSON,
  toTSV,
} from "./cell";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });
const json = (value: string): CellValue => ({ type: "json", value });
const f64 = (value: number): CellValue => ({ type: "f64", value });

describe("cell formatting", () => {
  it("distinguishes NULL from an empty string", () => {
    const nullCell: CellValue = { type: "null" };
    const emptyCell = text("");
    expect(isNullCell(nullCell)).toBe(true);
    expect(isNullCell(emptyCell)).toBe(false);
    expect(formatCellValue(nullCell)).toBe("NULL");
    expect(formatCellValue(emptyCell)).toBe("");
    expect(cellCopyText(nullCell)).toBe("");
    expect(cellCopyText(emptyCell)).toBe("");
  });

  it("preserves i64 display beyond Number.MAX_SAFE_INTEGER", () => {
    expect(formatCellValue(i64("9007199254740993"))).toBe("9007199254740993");
    expect(formatCellValue(i64("-9223372036854775808"))).toBe("-9223372036854775808");
    expect(formatCellValue(i64("9223372036854775807"))).toBe("9223372036854775807");
  });

  it("formats json and bytes raw values", () => {
    expect(formatCellValue(json('{"id":9223372036854775807}'))).toBe('{"id":9223372036854775807}');
    expect(formatCellValue({ type: "bytes", value: "3q2+7w==" })).toBe("3q2+7w==");
    expect(formatCellValue({ type: "bool", value: true })).toBe("true");
    expect(formatCellValue(f64(3.5))).toBe("3.5");
  });
});

describe("cell sorting", () => {
  it("sorts i64 numerically with BigInt, not lexicographically", () => {
    const values = [i64("100"), i64("20"), i64("-5"), i64("9007199254740993"), i64("9007199254740992")];
    const sorted = [...values].sort((a, b) => compareCells(a, b));
    expect(sorted.map((cell) => (cell.type === "i64" ? cell.value : ""))).toEqual([
      "-5",
      "20",
      "100",
      "9007199254740992",
      "9007199254740993",
    ]);
    const desc = [...values].sort((a, b) => compareCells(a, b, "desc"));
    expect(desc.map((cell) => (cell.type === "i64" ? cell.value : ""))).toEqual([
      "9007199254740993",
      "9007199254740992",
      "100",
      "20",
      "-5",
    ]);
  });

  it("compares i64 extremes correctly", () => {
    expect(compareI64Strings("-9223372036854775808", "9223372036854775807")).toBe(-1);
    expect(compareI64Strings("9007199254740993", "9007199254740992")).toBe(1);
    expect(compareI64Strings("42", "42")).toBe(0);
  });

  it("sorts NULLs last even in descending order", () => {
    const nullCell: CellValue = { type: "null" };
    const empty = text("");
    expect(compareCells(nullCell, empty)).toBe(1);
    expect(compareCells(nullCell, empty, "desc")).toBe(1);
    expect(compareCells(empty, nullCell)).toBe(-1);
    expect(compareCells(nullCell, nullCell)).toBe(0);
    // Empty string is a real value and sorts before non-empty text.
    expect(compareCells(empty, text("a"))).toBe(-1);
  });

  it("sorts f64 numerically and compares mixed i64/f64 exactly", () => {
    expect(compareCells(f64(-2.5), f64(1.25))).toBe(-1);
    expect(compareCells(i64("9007199254740993"), f64(9007199254740992))).toBe(1);
    expect(compareCells(i64("3"), f64(3.5))).toBe(-1);
    expect(compareCells(i64("-3"), f64(-3.5))).toBe(1);
    expect(compareCells(i64("3"), f64(3))).toBe(0);
  });

  it("sorts booleans and text lexicographically", () => {
    expect(compareCells({ type: "bool", value: false }, { type: "bool", value: true })).toBe(-1);
    expect(compareCells(text("apple"), text("banana"))).toBe(-1);
    expect(compareCells(text("10"), text("2"))).toBe(-1);
  });
});

describe("clipboard serialization", () => {
  it("escapes CSV fields and distinguishes NULL from empty string", () => {
    const rows: CellValue[][] = [
      [text("a,b"), text('say "hi"'), text("line1\nline2")],
      [{ type: "null" }, text(""), i64("9223372036854775807")],
    ];
    expect(toCSV(rows)).toBe('"a,b","say ""hi""","line1\nline2"\n,"",9223372036854775807');
  });

  it("adds CSV headers when requested", () => {
    expect(toCSV([[text("x")]], { columns: ["name"], includeHeader: true })).toBe("name\nx");
    expect(toCSV([[{ type: "null" }]], { columns: ["name"], includeHeader: true })).toBe("name\n");
  });

  it("escapes TSV tabs, newlines, and quotes", () => {
    const rows: CellValue[][] = [
      [text("a\tb"), text("x\ny"), text('q"z'), { type: "null" }, text("")],
      [text("plain"), i64("123"), { type: "bool", value: false }, text(" leading"), text("plain")],
    ];
    expect(toTSV(rows)).toBe(
      ['"a\tb"\t"x\ny"\t"q""z"\t\t""', "plain\t123\tfalse\t leading\tplain"].join("\n"),
    );
  });

  it("adds TSV headers when requested", () => {
    expect(toTSV([[i64("1")]], { columns: ["id"], includeHeader: true })).toBe("id\n1");
  });

  it("serializes JSON without Number() on i64 and embeds raw JSON losslessly", () => {
    const rawJson = '{"id": 9223372036854775807, "big": 123456789012345678901234567890}';
    const rows: CellValue[][] = [
      [
        i64("9223372036854775807"),
        i64("-9223372036854775808"),
        json(rawJson),
        { type: "null" },
        { type: "bool", value: true },
        f64(1.5),
        text('quote " backslash \\'),
        { type: "bytes", value: "3q2+7w==" },
      ],
    ];
    const encoded = toJSON(rows);
    expect(encoded).toBe(
      `[[9223372036854775807,-9223372036854775808,${rawJson},null,true,1.5,"quote \\" backslash \\\\","3q2+7w=="]]`,
    );
    expect(cellToJsonLiteral(i64("9007199254740993"))).toBe("9007199254740993");
    expect(cellToJsonLiteral(text(""))).toBe('""');
  });

  it("dispatches serializeRows by format", () => {
    const rows: CellValue[][] = [[text("a,b"), text("c")]];
    expect(serializeRows(rows, "csv")).toBe('"a,b",c');
    expect(serializeRows(rows, "tsv")).toBe("a,b\tc");
    expect(serializeRows(rows, "json")).toBe('[["a,b","c"]]');
  });

  it("handles empty result sets", () => {
    expect(toTSV([])).toBe("");
    expect(toCSV([])).toBe("");
    expect(toJSON([])).toBe("[]");
  });

  it("computes decoded base64 byte length", () => {
    expect(base64DecodedLength("")).toBe(0);
    expect(base64DecodedLength("3q2+7w==")).toBe(4);
    expect(base64DecodedLength("YQ==")).toBe(1);
    expect(base64DecodedLength("YWI=")).toBe(2);
  });
});

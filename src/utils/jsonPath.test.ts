import { describe, expect, it } from "vitest";
import {
  extractJsonPath,
  extractJsonPathCell,
  extractJsonPathFromNode,
  formatJsonNodeDisplay,
  formatJsonPathLabel,
  formatJsonPathValue,
  formatJsonSqlPath,
  formatPostgresJsonPath,
  formatSqliteJsonPath,
  jsonNodeToCellValue,
  parseJsonLossless,
} from "./jsonPath";

const DOCUMENT = JSON.stringify({
  customer: { tier: "gold", note: null },
  payload: {
    items: [
      { sku: "ABC-1", qty: 2 },
      { sku: "XYZ-9", qty: 5 },
    ],
  },
});

describe("lossless JSON parsing and path extraction", () => {
  it("parses nested objects and array indices", () => {
    const node = extractJsonPath(DOCUMENT, ["payload", "items", 0, "sku"]);
    expect(node?.kind).toBe("string");
    expect(formatJsonPathValue(DOCUMENT, ["payload", "items", 0, "sku"])).toBe(
      "ABC-1",
    );
    expect(extractJsonPath(DOCUMENT, ["customer", "tier"])?.kind).toBe("string");
    expect(formatJsonPathLabel(["payload", "items", 0, "sku"])).toBe(
      "payload.items[0].sku",
    );
  });

  it("distinguishes missing keys/nulls from explicit JSON null", () => {
    expect(extractJsonPath(DOCUMENT, ["customer", "missing"])).toBeUndefined();
    expect(extractJsonPath(DOCUMENT, ["payload", "items", 9])).toBeUndefined();
    expect(extractJsonPath(DOCUMENT, ["payload", 0])).toBeUndefined();
    expect(extractJsonPath(DOCUMENT, ["payload", "items", "0"])).toBeUndefined();
    expect(extractJsonPath(DOCUMENT, ["customer", "tier", "nested"])).toBeUndefined();
    expect(formatJsonPathValue(DOCUMENT, ["customer", "missing"])).toBeNull();

    const nullNode = extractJsonPath(DOCUMENT, ["customer", "note"]);
    expect(nullNode).toMatchObject({ kind: "null", raw: "null" });
    expect(formatJsonPathValue(DOCUMENT, ["customer", "note"])).toBe("null");
    expect(formatJsonNodeDisplay(nullNode!)).toBe("null");
  });

  it("handles invalid JSON without throwing", () => {
    expect(parseJsonLossless("{bad json}")).toBeNull();
    expect(parseJsonLossless('{"a": 1} trailing')).toBeNull();
    expect(parseJsonLossless('{"a": }')).toBeNull();
    expect(extractJsonPath("not json", ["a"])).toBeUndefined();
    expect(formatJsonPathValue("[1,2", [0])).toBeNull();
  });

  it("preserves large integers and decimals without Number() rounding", () => {
    const raw =
      '{"big":9223372036854775807,"huge":123456789012345678901234567890,"decimal":12345678901234567890.123456789,"neg":-9223372036854775808}';
    const root = parseJsonLossless(raw);
    expect(root).not.toBeNull();
    expect(extractJsonPath(raw, ["big"])).toMatchObject({
      kind: "number",
      raw: "9223372036854775807",
    });
    expect(extractJsonPath(raw, ["huge"])).toMatchObject({
      kind: "number",
      raw: "123456789012345678901234567890",
    });
    expect(formatJsonPathValue(raw, ["big"])).toBe("9223372036854775807");
    expect(formatJsonPathValue(raw, ["huge"])).toBe(
      "123456789012345678901234567890",
    );
    expect(formatJsonPathValue(raw, ["decimal"])).toBe(
      "12345678901234567890.123456789",
    );
    expect(formatJsonPathValue(raw, ["neg"])).toBe("-9223372036854775808");

    expect(jsonNodeToCellValue(extractJsonPath(raw, ["big"])!)).toEqual({
      type: "i64",
      value: "9223372036854775807",
    });
    expect(jsonNodeToCellValue(extractJsonPath(raw, ["neg"])!)).toEqual({
      type: "i64",
      value: "-9223372036854775808",
    });
    expect(jsonNodeToCellValue(extractJsonPath(raw, ["huge"])!)).toEqual({
      type: "text",
      value: "123456789012345678901234567890",
    });
    expect(jsonNodeToCellValue(extractJsonPath(raw, ["decimal"])!)).toEqual({
      type: "text",
      value: "12345678901234567890.123456789",
    });
  });

  it("converts extracted values into grid cell values", () => {
    const jsonCell = { type: "json" as const, value: DOCUMENT };
    expect(extractJsonPathCell(jsonCell, ["payload", "items", 0, "qty"])).toEqual({
      type: "i64",
      value: "2",
    });
    expect(extractJsonPathCell(jsonCell, ["customer", "tier"])).toEqual({
      type: "text",
      value: "gold",
    });
    expect(extractJsonPathCell(jsonCell, ["customer", "note"])).toEqual({
      type: "null",
    });
    expect(extractJsonPathCell(jsonCell, ["missing"])).toEqual({ type: "null" });
    expect(
      extractJsonPathCell(
        { type: "text", value: '{"ok":true,"obj":{"a":1}}' },
        ["ok"],
      ),
    ).toEqual({ type: "bool", value: true });
    expect(
      extractJsonPathCell(
        { type: "text", value: '{"ok":true,"obj":{"a":1}}' },
        ["obj"],
      ),
    ).toEqual({ type: "json", value: '{"a":1}' });
    expect(extractJsonPathCell({ type: "text", value: "oops" }, ["a"])).toEqual({
      type: "null",
    });
  });

  it("extracts from an already parsed node", () => {
    const root = parseJsonLossless(DOCUMENT)!;
    expect(extractJsonPathFromNode(root, ["customer", "tier"])?.kind).toBe(
      "string",
    );
  });
});

describe("SQL path formatting", () => {
  it("formats PostgreSQL paths with -> intermediates and ->> final segment", () => {
    expect(formatPostgresJsonPath("col", ["customer", "tier"])).toBe(
      "col -> 'customer' ->> 'tier'",
    );
    expect(formatPostgresJsonPath("col", ["payload", "items", 0, "sku"])).toBe(
      "col -> 'payload' -> 'items' -> 0 ->> 'sku'",
    );
    expect(formatPostgresJsonPath("col", ["tier"])).toBe("col ->> 'tier'");
    expect(formatPostgresJsonPath("col", ["items", 0])).toBe(
      "col -> 'items' ->> 0",
    );
    expect(formatPostgresJsonPath("col", ["it's"])).toBe("col ->> 'it''s'");
  });

  it("formats SQLite json_extract paths", () => {
    expect(formatSqliteJsonPath("col", ["customer", "tier"])).toBe(
      "json_extract(col, '$.customer.tier')",
    );
    expect(formatSqliteJsonPath("col", ["payload", "items", 0, "sku"])).toBe(
      "json_extract(col, '$.payload.items[0].sku')",
    );
    expect(formatSqliteJsonPath("col", ["weird key", "it's"])).toBe(
      "json_extract(col, '$.\"weird key\".\"it''s\"')",
    );
  });

  it("dispatches by driver", () => {
    expect(formatJsonSqlPath("postgres", "payload", ["customer", "tier"])).toBe(
      "payload -> 'customer' ->> 'tier'",
    );
    expect(formatJsonSqlPath("sqlite", "payload", ["customer", "tier"])).toBe(
      "json_extract(payload, '$.customer.tier')",
    );
  });

  it("formats path labels for headers and tooltips", () => {
    expect(formatJsonPathLabel(["customer", "tier"])).toBe("customer.tier");
    expect(formatJsonPathLabel(["payload", "items", 0, "sku"])).toBe(
      "payload.items[0].sku",
    );
    expect(formatJsonPathLabel(["space key", "a.b"])).toBe(
      '["space key"]["a.b"]',
    );
  });
});

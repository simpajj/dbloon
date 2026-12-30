import { describe, expect, it } from "vitest";
import {
  buildQueryParams,
  detectParameters,
  parameterInputToCellValue,
} from "./params";

function tokens(sql: string): string[] {
  return detectParameters(sql).map((parameter) => parameter.token);
}

describe("detectParameters", () => {
  it("finds ordered, deduplicated named parameters", () => {
    expect(tokens("SELECT * FROM t WHERE id = :id AND owner = :owner OR id = :id")).toEqual([
      ":id",
      ":owner",
    ]);
    expect(detectParameters("SELECT :tenant_id")).toEqual([
      { kind: "named", name: "tenant_id", token: ":tenant_id" },
    ]);
  });

  it("finds ordered, deduplicated positional parameters", () => {
    expect(tokens("SELECT $1, $2, $1, $10, $2")).toEqual(["$1", "$2", "$10"]);
    expect(detectParameters("SELECT $2")).toEqual([
      { kind: "positional", index: 2, token: "$2" },
    ]);
  });

  it("supports mixed named and positional parameters in appearance order", () => {
    expect(tokens("SELECT :tenant, $1, :id, $2, $1, :tenant")).toEqual([
      ":tenant",
      "$1",
      ":id",
      "$2",
    ]);
  });

  it("ignores casts, assignments, strings, identifiers, comments, and dollar quotes", () => {
    const sql = `
      SELECT
        payload::jsonb,
        now()::date,
        '12:30:00' AS noon,
        'literal :not_a_param and $1' AS text_lit,
        "quoted :not_a_param" AS quoted_ident,
        $$ :not_a_param and $2 $$ AS dollar_body,
        $tag$ :also_not $3 $tag$ AS tagged_body,
        -- :comment and $4
        /* nested /* :block $5 */ still :block2 */
        value
      FROM events
      WHERE tenant = :tenant
        AND payload ->> :field = $6
      -- trailing := assignment-like and :ignored
    `;
    expect(tokens(sql)).toEqual([":tenant", ":field", "$6"]);
  });

  it("ignores PL/pgSQL assignment := and PostgreSQL casts", () => {
    expect(tokens("x := 1; y := :value; z = now()::date")).toEqual([":value"]);
    expect(tokens("SELECT created_at::timestamptz, :id")).toEqual([":id"]);
    expect(tokens("SELECT $$ BEGIN x := :ignored; END $$")).toEqual([]);
  });

  it("does not treat identifiers containing dollars as placeholders", () => {
    expect(tokens("SELECT foo$bar$, foo$1 FROM t")).toEqual([]);
  });
});

describe("parameter input conversion", () => {
  it("keeps signed 64-bit integers lossless as strings", () => {
    expect(
      parameterInputToCellValue({ type: "integer", value: "9223372036854775807" }),
    ).toEqual({ ok: true, value: { type: "i64", value: "9223372036854775807" } });
    expect(
      parameterInputToCellValue({ type: "integer", value: "-9223372036854775808" }),
    ).toEqual({ ok: true, value: { type: "i64", value: "-9223372036854775808" } });
    expect(
      parameterInputToCellValue({ type: "integer", value: "9223372036854775808" }).ok,
    ).toBe(false);
    expect(parameterInputToCellValue({ type: "integer", value: "12.5" }).ok).toBe(false);
  });

  it("maps text, decimal, boolean, null, and json types", () => {
    expect(
      parameterInputToCellValue({ type: "text", value: "O'Brien" }),
    ).toEqual({ ok: true, value: { type: "text", value: "O'Brien" } });
    expect(
      parameterInputToCellValue({ type: "decimal", value: "3.5" }),
    ).toEqual({ ok: true, value: { type: "f64", value: 3.5 } });
    expect(
      parameterInputToCellValue({ type: "boolean", value: "false" }),
    ).toEqual({ ok: true, value: { type: "bool", value: false } });
    expect(
      parameterInputToCellValue({ type: "null", value: "ignored" }),
    ).toEqual({ ok: true, value: { type: "null" } });
    expect(
      parameterInputToCellValue({ type: "json", value: '{"big":9223372036854775807}' }),
    ).toEqual({
      ok: true,
      value: { type: "json", value: '{"big":9223372036854775807}' },
    });
  });

  it("builds QueryParam bindings with placeholder tokens", () => {
    const placeholders = detectParameters("SELECT :id, $1");
    const result = buildQueryParams(placeholders, {
      ":id": { type: "integer", value: "7" },
      $1: { type: "text", value: "x" },
    });
    expect(result).toEqual({
      ok: true,
      params: [
        { name: ":id", value: { type: "i64", value: "7" } },
        { name: "$1", value: { type: "text", value: "x" } },
      ],
    });
  });
});

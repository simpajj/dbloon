import { describe, expect, it } from "vitest";
import { dialectForDriver, formatSql } from "./formatSql";

describe("dialect mapping", () => {
  it("maps dbloon drivers to sql-formatter dialects", () => {
    expect(dialectForDriver("postgres")).toBe("postgresql");
    expect(dialectForDriver("sqlite")).toBe("sqlite");
  });
});

describe("PostgreSQL formatting", () => {
  it("uppercases keywords, uses two-space indentation, and breaks clauses", () => {
    const result = formatSql(
      "select id, name from users where id = 1 and active = true order by name;",
      "postgres",
    );

    expect(result.error).toBeNull();
    expect(result.sql).toBe(
      [
        "SELECT",
        "  id,",
        "  name",
        "FROM",
        "  users",
        "WHERE",
        "  id = 1",
        "  AND active = TRUE",
        "ORDER BY",
        "  name;",
      ].join("\n"),
    );
  });

  it("preserves PostgreSQL parameter placeholders", () => {
    const result = formatSql(
      "select * from events where id = $1 and tenant = :tenant and created_at > $2;",
      "postgres",
    );

    expect(result.error).toBeNull();
    expect(result.sql).toContain("id = $1");
    expect(result.sql).toContain("tenant = :tenant");
    expect(result.sql).toContain("created_at > $2");
    expect(result.sql).toContain("SELECT\n  *\nFROM\n  events");
  });

  it("keeps casts and operators intact when formatting placeholders", () => {
    const result = formatSql(
      "select payload::jsonb, created_at::text from events where tenant = :tenant;",
      "postgres",
    );

    expect(result.error).toBeNull();
    expect(result.sql).toContain("payload::jsonb");
    expect(result.sql).toContain("created_at::text");
    expect(result.sql).toContain("tenant = :tenant");
  });

  it("preserves dollar-quoted function bodies verbatim", () => {
    const untaggedBody = "begin\n  perform 1;\n  return x + 1;\nend;";
    const untagged = formatSql(
      `create or replace function bump(x int) returns int language plpgsql as $$\n${untaggedBody}\n$$;`,
      "postgres",
    );
    expect(untagged.error).toBeNull();
    expect(untagged.sql).toContain(`$$\n${untaggedBody}\n$$`);
    expect(untagged.sql).toContain("CREATE OR REPLACE FUNCTION");

    const taggedBody = "begin\n  raise notice 'x;y';\n  perform 2;\nend;";
    const tagged = formatSql(
      `create function notify_me() returns void as $fn_body$\n${taggedBody}\n$fn_body$ language plpgsql;`,
      "postgres",
    );
    expect(tagged.error).toBeNull();
    expect(tagged.sql).toContain(`$fn_body$\n${taggedBody}\n$fn_body$`);
    expect(tagged.sql).toContain("CREATE FUNCTION");
  });
});

describe("SQLite formatting", () => {
  it("uppercases keywords and formats clauses for SQLite", () => {
    const result = formatSql(
      "select id, name from users where active = 1 order by name limit 10;",
      "sqlite",
    );

    expect(result.error).toBeNull();
    expect(result.sql).toBe(
      [
        "SELECT",
        "  id,",
        "  name",
        "FROM",
        "  users",
        "WHERE",
        "  active = 1",
        "ORDER BY",
        "  name",
        "LIMIT",
        "  10;",
      ].join("\n"),
    );
  });

  it("preserves SQLite parameter placeholders", () => {
    const result = formatSql(
      "select * from users where id = :id and active = ? and rowid = ?2 and tag = $tag;",
      "sqlite",
    );

    expect(result.error).toBeNull();
    expect(result.sql).toContain("id = :id");
    expect(result.sql).toContain("active = ?");
    expect(result.sql).toContain("rowid = ?2");
    expect(result.sql).toContain("tag = $tag");
  });
});

describe("graceful fallback", () => {
  it("leaves invalid SQL untouched and returns a concise error", () => {
    const original = "select * from (";
    for (const driver of ["postgres", "sqlite"] as const) {
      const result = formatSql(original, driver);
      expect(result.sql).toBe(original);
      expect(result.error).not.toBeNull();
      expect(result.error).toMatch(/^Could not format SQL: Parse error/);
      expect(result.error).not.toContain("\n");
      expect(result.error!.length).toBeLessThanOrEqual(180);
    }
  });

  it("does not modify blank input", () => {
    expect(formatSql("  \n\t", "postgres")).toEqual({
      sql: "  \n\t",
      error: null,
    });
    expect(formatSql("", "sqlite")).toEqual({ sql: "", error: null });
  });
});

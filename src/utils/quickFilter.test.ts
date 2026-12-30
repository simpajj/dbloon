import { describe, expect, it } from "vitest";
import {
  analyzeQuickFilterQuery,
  buildQuickFilterSql,
  buildTableQuickFilterSql,
} from "./quickFilter";

describe("quick-filter SQL rewriting", () => {
  it("injects a top-level WHERE while preserving ORDER BY, LIMIT, and OFFSET", () => {
    const result = buildQuickFilterSql(
      "SELECT * FROM users ORDER BY created_at DESC LIMIT 10 OFFSET 5;",
      "status = 'active' AND total > 100",
    );
    expect(result).toEqual({
      ok: true,
      sql: "SELECT * FROM users\nWHERE status = 'active' AND total > 100\nORDER BY created_at DESC LIMIT 10 OFFSET 5;",
      filter: "status = 'active' AND total > 100",
      schema: null,
      table: "users",
      alias: null,
    });
  });

  it("replaces an existing top-level WHERE and accepts an optional leading WHERE", () => {
    const result = buildQuickFilterSql(
      "SELECT id, name FROM public.users WHERE status = 'old' ORDER BY id LIMIT 5;",
      "WHERE status = 'new' AND id > 10",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sql).toBe(
      "SELECT id, name FROM public.users\nWHERE status = 'new' AND id > 10\nORDER BY id LIMIT 5;",
    );
    expect(result.filter).toBe("status = 'new' AND id > 10");
    expect(result.schema).toBe("public");
    expect(result.table).toBe("users");
  });

  it("clears an applied filter back to an unfiltered query and leaves clean bases untouched", () => {
    const base = "SELECT * FROM users ORDER BY id LIMIT 5;";
    const filtered = buildQuickFilterSql(base, "status = 'active'");
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    expect(filtered.sql).toBe(
      "SELECT * FROM users\nWHERE status = 'active'\nORDER BY id LIMIT 5;",
    );
    const cleared = buildQuickFilterSql(filtered.sql, "   ");
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.sql).toBe("SELECT * FROM users\nORDER BY id LIMIT 5;");
    expect(cleared.sql).not.toMatch(/\bWHERE\b/);

    const untouched = "  SELECT * FROM users ORDER BY id;  ";
    const noWhere = buildQuickFilterSql(untouched, "");
    expect(noWhere.ok).toBe(true);
    if (noWhere.ok) expect(noWhere.sql).toBe(untouched);

    const withoutWhere = buildQuickFilterSql(
      "SELECT * FROM users\nWHERE status = 'old'\nORDER BY id LIMIT 5;",
      "",
    );
    expect(withoutWhere.ok).toBe(true);
    if (withoutWhere.ok) {
      expect(withoutWhere.sql).toBe("SELECT * FROM users\nORDER BY id LIMIT 5;");
    }
  });

  it("ignores keywords and semicolons inside quoted strings, identifiers, comments, and dollar bodies", () => {
    const base =
      'SELECT \'WHERE ORDER BY LIMIT\' AS note, "from" FROM "my;table" -- fake WHERE\n' +
      "WHERE old = 'a;b' /* ORDER BY nope ; */\n" +
      'ORDER BY "limit" DESC LIMIT 3 OFFSET 1;';
    const result = buildQuickFilterSql(
      base,
      "status = 'a;b' -- keep; comment\nAND note = $$ORDER BY$$",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sql).toBe(
      'SELECT \'WHERE ORDER BY LIMIT\' AS note, "from" FROM "my;table" -- fake WHERE\n' +
        "WHERE status = 'a;b' -- keep; comment\nAND note = $$ORDER BY$$\n" +
        'ORDER BY "limit" DESC LIMIT 3 OFFSET 1;',
    );
    expect(result.table).toBe("my;table");

    const analysis = analyzeQuickFilterQuery(base);
    expect(analysis.ok).toBe(true);
    if (analysis.ok) {
      expect(analysis.where).not.toBeNull();
      expect(analysis.orderBy).not.toBeNull();
      expect(analysis.limit).not.toBeNull();
      expect(analysis.offset).not.toBeNull();
    }
  });

  it("allows expression targets, aliases, schema-qualified tables, and subqueries inside WHERE", () => {
    const base =
      'SELECT u.id, lower(u.name) AS name FROM "public"."users" AS u ORDER BY u.id LIMIT 10';
    const result = buildQuickFilterSql(
      base,
      "u.id IN (SELECT user_id FROM members WHERE active = true)",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sql).toBe(
      'SELECT u.id, lower(u.name) AS name FROM "public"."users" AS u\n' +
        "WHERE u.id IN (SELECT user_id FROM members WHERE active = true)\n" +
        "ORDER BY u.id LIMIT 10",
    );
    expect(result.alias).toBe("u");
  });
});

describe("quick-filter complex query rejection", () => {
  const cases: Array<[string, RegExp]> = [
    ["WITH recent AS (SELECT * FROM users) SELECT * FROM recent", /CTEs/i],
    ["SELECT * FROM users u JOIN orders o ON o.id = u.id", /JOIN/i],
    ["SELECT * FROM users LEFT JOIN orders ON true", /JOIN/i],
    ["SELECT status, count(*) FROM users GROUP BY status", /GROUP BY/i],
    ["SELECT status FROM users GROUP BY status HAVING count(*) > 1", /GROUP BY/i],
    ["SELECT id FROM users UNION SELECT id FROM admins", /UNION/i],
    [
      "SELECT id, (SELECT count(*) FROM orders o WHERE o.user_id = users.id) AS orders FROM users",
      /Subqueries in the SELECT list/i,
    ],
    ["SELECT * FROM (SELECT * FROM users) u", /Derived tables|subqueries in FROM/i],
    ["SELECT * FROM users, orders", /multiple tables/i],
    ["SELECT DISTINCT status FROM users", /DISTINCT/i],
    ["SELECT * FROM users; SELECT * FROM orders", /single SELECT/i],
    ["UPDATE users SET name = 'x'", /single-table SELECT/i],
  ];

  it.each(cases)("rejects %s", (sql, reason) => {
    const result = buildQuickFilterSql(sql, "id = 1");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(reason);
    const analysis = analyzeQuickFilterQuery(sql);
    expect(analysis.ok).toBe(false);
  });
});

describe("quick-filter expression validation", () => {
  it("rejects top-level semicolons, extra clauses, and unbalanced input", () => {
    const semicolon = buildQuickFilterSql(
      "SELECT * FROM users",
      "id = 1; DROP TABLE users",
    );
    expect(semicolon.ok).toBe(false);
    if (!semicolon.ok) expect(semicolon.reason).toMatch(/semicolons/i);

    const clause = buildQuickFilterSql(
      "SELECT * FROM users",
      "id = 1 ORDER BY id",
    );
    expect(clause.ok).toBe(false);
    if (!clause.ok) expect(clause.reason).toMatch(/WHERE expression/i);

    const unbalanced = buildQuickFilterSql(
      "SELECT * FROM users",
      "(id = 1",
    );
    expect(unbalanced.ok).toBe(false);

    const unclosed = buildQuickFilterSql(
      "SELECT * FROM users",
      "name = 'unterminated",
    );
    expect(unclosed.ok).toBe(false);
  });

  it("rejects unclosed comments and strings in base queries", () => {
    expect(
      analyzeQuickFilterQuery("SELECT * FROM users /* unclosed").ok,
    ).toBe(false);
    expect(
      analyzeQuickFilterQuery("SELECT 'unterminated FROM users").ok,
    ).toBe(false);
  });
});

describe("quick-filter table metadata builder", () => {
  it("quotes schema/table/columns and injects or clears WHERE", () => {
    const noFilter = buildTableQuickFilterSql(
      { schema: "public", name: 'user"data', limit: 100 },
      "",
    );
    expect(noFilter.ok).toBe(true);
    if (noFilter.ok) {
      expect(noFilter.sql).toBe(
        'SELECT * FROM "public"."user""data"\nLIMIT 100;',
      );
    }

    const filtered = buildTableQuickFilterSql(
      {
        schema: "public",
        name: "users",
        columns: ["id", "weird name"],
        orderBy: "id DESC",
        limit: 50,
        offset: 10,
      },
      "status = 'active'",
    );
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    expect(filtered.sql).toBe(
      'SELECT "id", "weird name" FROM "public"."users"\n' +
        "WHERE status = 'active'\n" +
        "ORDER BY id DESC\nLIMIT 50\nOFFSET 10;",
    );

    const cleared = buildTableQuickFilterSql(
      { name: "users" },
      "   ",
    );
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.sql).toBe('SELECT * FROM "users";');
  });

  it("validates table metadata inputs", () => {
    expect(buildTableQuickFilterSql({ name: "   " }, "id = 1").ok).toBe(false);
    expect(
      buildTableQuickFilterSql({ name: "users", limit: -1 }, "id = 1").ok,
    ).toBe(false);
    expect(
      buildTableQuickFilterSql({ name: "users", columns: [] }, "id = 1").ok,
    ).toBe(false);
  });
});

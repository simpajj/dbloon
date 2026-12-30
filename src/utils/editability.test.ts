import { describe, expect, it } from "vitest";
import type { ColumnMeta, RelationInfo } from "../bindings";
import {
  analyzeSelectForEditing,
  resolveEditability,
  resolveTableEditability,
} from "./editability";

function column(name: string, primaryKey = false, typeName = "text"): ColumnMeta {
  return { name, typeName, typeOid: null, nullable: true, primaryKey };
}

function resultColumns(names: string[]): ColumnMeta[] {
  return names.map((name) => column(name));
}

const users: RelationInfo = {
  schema: "public",
  name: "users",
  kind: "table",
  columns: [
    column("id", true, "bigint"),
    column("email", false, "text"),
    column("name", false, "text"),
  ],
};

const composite: RelationInfo = {
  schema: "public",
  name: "orders",
  kind: "table",
  columns: [
    column("tenant_id", true, "int8"),
    column("id", true, "int8"),
    column("total", false, "numeric(12,2)"),
  ],
};

describe("single-table SELECT analysis", () => {
  it("accepts simple SELECTs with aliases, schema qualification, and WHERE/ORDER/LIMIT", () => {
    const star = analyzeSelectForEditing("SELECT * FROM users;");
    expect(star.ok).toBe(true);
    if (star.ok) {
      expect(star.select).toEqual({
        schema: null,
        table: "users",
        alias: null,
        items: [{ kind: "star", qualifier: null }],
      });
    }

    const qualified = analyzeSelectForEditing(
      'SELECT "u"."id", u.email AS contact FROM "public"."users" AS u WHERE u.id > 0 ORDER BY u.id LIMIT 10;',
    );
    expect(qualified.ok).toBe(true);
    if (qualified.ok) {
      expect(qualified.select.schema).toBe("public");
      expect(qualified.select.table).toBe("users");
      expect(qualified.select.alias).toBe("u");
      expect(qualified.select.items).toEqual([
        { kind: "column", qualifier: "u", name: "id", alias: null },
        { kind: "column", qualifier: "u", name: "email", alias: "contact" },
      ]);
    }

    const starQualified = analyzeSelectForEditing("SELECT u.* FROM users u");
    expect(starQualified.ok).toBe(true);
    if (starQualified.ok) {
      expect(starQualified.select.items).toEqual([{ kind: "star", qualifier: "u" }]);
    }

    const whereSubquery = analyzeSelectForEditing(
      "SELECT id, email FROM users WHERE id IN (SELECT id FROM allowed)",
    );
    expect(whereSubquery.ok).toBe(true);
  });

  it("rejects JOINs, GROUP BY, DISTINCT, set operations, CTEs, aggregates, and target-list subqueries", () => {
    const cases: Array<[string, RegExp]> = [
      ["WITH x AS (SELECT * FROM users) SELECT * FROM x", /CTEs/i],
      ["SELECT DISTINCT id FROM users", /DISTINCT/i],
      ["SELECT count(*) FROM users", /Subqueries, aggregates/i],
      ["SELECT max(id) AS max_id FROM users", /Subqueries, aggregates/i],
      ["SELECT * FROM users u JOIN orders o ON o.id = u.id", /JOIN/i],
      ["SELECT * FROM users LEFT JOIN orders ON true", /JOIN/i],
      ["SELECT id FROM users, orders", /multiple tables/i],
      ["SELECT id FROM users GROUP BY id", /GROUP BY/i],
      ["SELECT id FROM users HAVING id > 0", /GROUP BY/i],
      ["SELECT id FROM users UNION SELECT id FROM orders", /UNION/i],
      ["SELECT (SELECT max(id) FROM users) AS m FROM users", /Subqueries, aggregates/i],
      ["SELECT id + 1 FROM users", /expressions or literals|cannot be mapped/i],
      ["SELECT 1 FROM users", /expressions or literals/i],
      ["SELECT id FROM (SELECT id FROM users) s", /single table/i],
      ["UPDATE users SET name = 'x'", /single-table SELECT/i],
      ["SELECT 1", /select from a single table/i],
    ];
    for (const [sql, pattern] of cases) {
      const analysis = analyzeSelectForEditing(sql);
      expect(analysis.ok, sql).toBe(false);
      if (!analysis.ok) {
        expect(analysis.reason, sql).toMatch(pattern);
      }
    }
  });
});

describe("primary-key editability resolution", () => {
  it("maps result columns by position, including aliases and star expansion", () => {
    const result = resolveEditability(
      'SELECT id, email AS contact FROM "public"."users"',
      resultColumns(["id", "contact"]),
      users,
      "postgres",
    );
    expect(result.editable).toBe(true);
    if (result.editable) {
      expect(result.target.schema).toBe("public");
      expect(result.target.table).toBe("users");
      expect(result.target.sourceColumns).toEqual(["id", "email"]);
      expect(result.target.pkColumns).toEqual(["id"]);
      expect(result.target.pkResultIndices).toEqual([0]);
    }

    const star = resolveEditability(
      "SELECT * FROM users",
      resultColumns(["id", "email", "name"]),
      users,
      "postgres",
    );
    expect(star.editable).toBe(true);
    if (star.editable) {
      expect(star.target.sourceColumns).toEqual(["id", "email", "name"]);
    }

    const alias = resolveEditability(
      "SELECT u.id, u.email FROM users u",
      resultColumns(["id", "email"]),
      users,
      "postgres",
    );
    expect(alias.editable).toBe(true);

    const wrongAlias = resolveEditability(
      "SELECT x.id, x.email FROM users u",
      resultColumns(["id", "email"]),
      users,
      "postgres",
    );
    expect(wrongAlias.editable).toBe(false);
    if (!wrongAlias.editable) {
      expect(wrongAlias.reason).toMatch(/qualifier/i);
    }
  });

  it("requires the full primary key set and a base table", () => {
    const missingPk = resolveEditability(
      "SELECT email FROM users",
      resultColumns(["email"]),
      users,
      "postgres",
    );
    expect(missingPk.editable).toBe(false);
    if (!missingPk.editable) expect(missingPk.reason).toMatch(/id/);

    const singleComposite = resolveEditability(
      "SELECT id, total FROM orders",
      resultColumns(["id", "total"]),
      composite,
      "postgres",
    );
    expect(singleComposite.editable).toBe(false);
    if (!singleComposite.editable) expect(singleComposite.reason).toMatch(/tenant_id/);

    const fullComposite = resolveEditability(
      "SELECT tenant_id, id, total FROM orders",
      resultColumns(["tenant_id", "id", "total"]),
      composite,
      "postgres",
    );
    expect(fullComposite.editable).toBe(true);
    if (fullComposite.editable) {
      expect(fullComposite.target.pkColumns).toEqual(["tenant_id", "id"]);
      expect(fullComposite.target.pkResultIndices).toEqual([0, 1]);
    }

    const noPkRelation: RelationInfo = {
      schema: "public",
      name: "logs",
      kind: "table",
      columns: [column("message")],
    };
    const noPk = resolveEditability(
      "SELECT message FROM logs",
      resultColumns(["message"]),
      noPkRelation,
      "postgres",
    );
    expect(noPk.editable).toBe(false);
    if (!noPk.editable) expect(noPk.reason).toMatch(/no primary key/i);

    const view: RelationInfo = { ...users, kind: "view", name: "active_users" };
    const viewResult = resolveEditability(
      "SELECT * FROM active_users",
      resultColumns(["id", "email", "name"]),
      view,
      "postgres",
    );
    expect(viewResult.editable).toBe(false);
    if (!viewResult.editable) expect(viewResult.reason).toMatch(/base tables/i);
  });

  it("disables inline editing when the connection is marked read-only", () => {
    const result = resolveEditability(
      "SELECT * FROM users",
      resultColumns(["id", "email", "name"]),
      users,
      "postgres",
      true,
    );
    expect(result.editable).toBe(false);
    if (!result.editable) {
      expect(result.reason).toBe("Connection is marked read-only");
    }

    const tableOnly = resolveTableEditability(
      { schema: null, table: "users", alias: null, items: [{ kind: "star", qualifier: null }] },
      resultColumns(["id", "email", "name"]),
      users,
      "postgres",
      true,
    );
    expect(tableOnly.editable).toBe(false);
    if (!tableOnly.editable) {
      expect(tableOnly.reason).toBe("Connection is marked read-only");
    }
  });

  it("rejects duplicate source columns and result/column mapping mismatches", () => {
    const duplicate = resolveEditability(
      "SELECT id, id FROM users",
      resultColumns(["id", "id"]),
      users,
      "postgres",
    );
    expect(duplicate.editable).toBe(false);
    if (!duplicate.editable) expect(duplicate.reason).toMatch(/duplicate source column/i);

    const mismatch = resolveEditability(
      "SELECT id, email FROM users",
      resultColumns(["id"]),
      users,
      "postgres",
    );
    expect(mismatch.editable).toBe(false);
    if (!mismatch.editable) expect(mismatch.reason).toMatch(/mapped to table columns/i);
  });

  it("matches SQLite identifiers case-insensitively while preserving catalog names", () => {
    const sqliteUsers: RelationInfo = {
      schema: null,
      name: "Users",
      kind: "table",
      columns: [column("ID", true, "INTEGER"), column("Name", false, "TEXT")],
    };
    const analysis = analyzeSelectForEditing("SELECT id, name FROM Users");
    expect(analysis.ok).toBe(true);
    if (analysis.ok) {
      const resolved = resolveTableEditability(
        analysis.select,
        resultColumns(["id", "name"]),
        sqliteUsers,
        "sqlite",
      );
      expect(resolved.editable).toBe(true);
      if (resolved.editable) {
        expect(resolved.target.schema).toBe(null);
        expect(resolved.target.table).toBe("Users");
        expect(resolved.target.sourceColumns).toEqual(["ID", "Name"]);
        expect(resolved.target.pkColumns).toEqual(["ID"]);
      }
    }
  });
});

import { describe, expect, it } from "vitest";
import {
  extractStatement,
  findTopLevelSemicolons,
  isReadOnlySql,
  quoteIdentifier,
  quoteQualifiedName,
} from "./sql";

describe("identifier quoting", () => {
  it("double-quotes identifiers and escapes embedded quotes", () => {
    expect(quoteIdentifier("users")).toBe('"users"');
    expect(quoteIdentifier('weird"name')).toBe('"weird""name"');
    expect(quoteQualifiedName(["public", "user data"])).toBe('"public"."user data"');
  });
});

describe("top-level semicolon scanning", () => {
  it("ignores semicolons in single and double quotes", () => {
    const sql = `SELECT ';' AS a, "semi;col" FROM t; SELECT 'it''s;here' AS b;`;
    expect(findTopLevelSemicolons(sql)).toEqual([sql.indexOf("FROM t;") + 6, sql.length - 1]);
    expect(extractStatement(sql, sql.indexOf("SELECT ';'"))).toBe(`SELECT ';' AS a, "semi;col" FROM t;`);
    expect(extractStatement(sql, sql.lastIndexOf("SELECT"))).toBe(`SELECT 'it''s;here' AS b;`);
  });

  it("ignores semicolons in line and block comments", () => {
    const sql = `SELECT 1; -- comment ; with semicolon\nSELECT 2 /* block ; ; */ AS two; SELECT 3;`;
    expect(findTopLevelSemicolons(sql)).toHaveLength(3);
    expect(extractStatement(sql, sql.indexOf("SELECT 2"))).toBe(
      "-- comment ; with semicolon\nSELECT 2 /* block ; ; */ AS two;",
    );
    expect(extractStatement(sql, sql.indexOf("-- comment"))).toBe(
      "-- comment ; with semicolon\nSELECT 2 /* block ; ; */ AS two;",
    );
    // Cursor in trailing whitespace after the final semicolon falls back to the previous statement.
    expect(extractStatement(sql, sql.length)).toBe("SELECT 3;");
  });

  it("handles nested block comments", () => {
    const sql = `SELECT /* outer /* inner ; */ still ; */ 1; SELECT 2;`;
    expect(findTopLevelSemicolons(sql)).toHaveLength(2);
    expect(extractStatement(sql, 0)).toBe("SELECT /* outer /* inner ; */ still ; */ 1;");
  });
});

describe("dollar-quoted bodies", () => {
  it("ignores semicolons inside $$ bodies", () => {
    const sql = `DO $$ BEGIN PERFORM 1; PERFORM 2; END $$; SELECT 42;`;
    expect(findTopLevelSemicolons(sql)).toHaveLength(2);
    expect(extractStatement(sql, sql.indexOf("PERFORM 2"))).toBe(
      "DO $$ BEGIN PERFORM 1; PERFORM 2; END $$;",
    );
    expect(extractStatement(sql, sql.indexOf("SELECT 42"))).toBe("SELECT 42;");
  });

  it("ignores semicolons inside tagged $tag$ bodies", () => {
    const sql = `CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN RAISE NOTICE 'x;y'; END; $fn$ LANGUAGE plpgsql; SELECT next;`;
    expect(findTopLevelSemicolons(sql)).toHaveLength(2);
    expect(extractStatement(sql, 0)).toBe(
      "CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN RAISE NOTICE 'x;y'; END; $fn$ LANGUAGE plpgsql;",
    );
    expect(extractStatement(sql, sql.length)).toBe("SELECT next;");
  });

  it("does not treat identifiers containing $ as dollar quotes", () => {
    const sql = `SELECT foo$bar$ FROM t; SELECT 2;`;
    expect(findTopLevelSemicolons(sql)).toHaveLength(2);
    expect(extractStatement(sql, 0)).toBe("SELECT foo$bar$ FROM t;");
  });
});

describe("cursor and selection extraction", () => {
  const sql = "  SELECT 1;\n  SELECT 2\n  FROM t;\n  SELECT 3;  ";

  it("extracts the statement containing the cursor", () => {
    expect(extractStatement(sql, 2)).toBe("SELECT 1;");
    expect(extractStatement(sql, sql.indexOf("FROM t"))).toBe("SELECT 2\n  FROM t;");
    expect(extractStatement(sql, sql.indexOf("SELECT 3") + 3)).toBe("SELECT 3;");
  });

  it("uses a non-empty selection trimmed", () => {
    const from = sql.indexOf("SELECT 2");
    const to = sql.indexOf("SELECT 2") + "SELECT 2".length;
    expect(extractStatement(sql, 0, { from, to })).toBe("SELECT 2");
  });

  it("returns null for empty/comment-only input", () => {
    expect(extractStatement("", 0)).toBeNull();
    expect(extractStatement("   \n\t", 2)).toBeNull();
    expect(extractStatement("-- only a comment\n", 5)).toBeNull();
    expect(extractStatement("SELECT 1; -- trailing\n", "SELECT 1; -- trailing\n".length)).toBe("SELECT 1;");
    expect(extractStatement("SELECT 1;", 0, { from: 2, to: 2 })).toBe("SELECT 1;");
    expect(extractStatement("SELECT 1;", 0, { from: 8, to: 9 })).toBeNull();
  });

  it("skips empty segments caused by repeated semicolons", () => {
    expect(extractStatement("SELECT 1;;", 9)).toBe("SELECT 1;");
    expect(extractStatement(";;; SELECT 1;", 0)).toBe("SELECT 1;");
  });

  it("cursor on a semicolon stays with the statement it terminates", () => {
    const doc = "SELECT 1; SELECT 2;";
    expect(extractStatement(doc, doc.indexOf(";"))).toBe("SELECT 1;");
    expect(extractStatement(doc, doc.indexOf(";") + 1)).toBe("SELECT 2;");
  });

  it("handles SQLite bracket quoting", () => {
    const doc = "SELECT [a;b] FROM t; SELECT 2;";
    expect(findTopLevelSemicolons(doc)).toHaveLength(2);
    expect(extractStatement(doc, 0)).toBe("SELECT [a;b] FROM t;");
  });
});

describe("read-only classification", () => {
  it("recognizes read statements", () => {
    expect(isReadOnlySql("SELECT * FROM t")).toBe(true);
    expect(isReadOnlySql("  -- comment\n WITH x AS (SELECT 1) SELECT * FROM x")).toBe(true);
    expect(isReadOnlySql("SHOW server_version")).toBe(true);
    expect(isReadOnlySql("EXPLAIN SELECT 1")).toBe(true);
    expect(isReadOnlySql("VALUES (1), (2)")).toBe(true);
  });

  it("flags mutating statements and data-modifying CTEs", () => {
    expect(isReadOnlySql("UPDATE t SET x = 1 RETURNING *")).toBe(false);
    expect(isReadOnlySql("INSERT INTO t VALUES (1)")).toBe(false);
    expect(isReadOnlySql("WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x")).toBe(false);
    expect(isReadOnlySql("EXPLAIN ANALYZE UPDATE t SET x = 1")).toBe(false);
    expect(isReadOnlySql("PRAGMA journal_mode = WAL")).toBe(false);
    expect(isReadOnlySql("CREATE TABLE t (id int)")).toBe(false);
  });
});

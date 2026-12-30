import { describe, expect, it } from "vitest";
import {
  isConnectionReadOnly,
  requiresReadOnlyConfirmation,
} from "./readOnlyGuard";

describe("read-only guardrail classification", () => {
  it("requires confirmation for mutating statements on read-only connections", () => {
    const statements = [
      "INSERT INTO users VALUES (1)",
      "UPDATE users SET name = 'x'",
      "DELETE FROM users",
      "DROP TABLE users",
      "ALTER TABLE users ADD COLUMN age int",
      "TRUNCATE users",
      "CREATE TABLE t (id int)",
      "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x",
      "EXPLAIN ANALYZE UPDATE users SET name = 'x'",
    ];
    for (const sql of statements) {
      expect(requiresReadOnlyConfirmation(true, sql), sql).toBe(true);
    }
  });

  it("does not require confirmation for read-only SQL or unguarded connections", () => {
    const readOnlyStatements = [
      "SELECT * FROM users",
      "SHOW server_version",
      "VALUES (1), (2)",
      "EXPLAIN SELECT * FROM users",
      "WITH x AS (SELECT 1) SELECT * FROM x",
    ];
    for (const sql of readOnlyStatements) {
      expect(requiresReadOnlyConfirmation(true, sql), sql).toBe(false);
    }
    expect(requiresReadOnlyConfirmation(false, "DROP TABLE users")).toBe(false);
  });

  it("treats either the config guardrail or the live session as read-only", () => {
    expect(isConnectionReadOnly({ readOnly: true }, null)).toBe(true);
    expect(isConnectionReadOnly({ readOnly: false }, { readOnly: true })).toBe(true);
    expect(isConnectionReadOnly({ readOnly: false }, { readOnly: false })).toBe(false);
    expect(isConnectionReadOnly(undefined, undefined)).toBe(false);
  });
});

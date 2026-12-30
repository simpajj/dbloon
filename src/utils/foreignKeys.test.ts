import { describe, expect, it } from "vitest";
import type { CellValue, ForeignKeyMeta } from "../bindings";
import {
  buildForeignKeyLookupSql,
  findForeignKeyForColumn,
  formatForeignKeyTarget,
  resolveResultForeignKeys,
} from "./foreignKeys";

function foreignKey(overrides: Partial<ForeignKeyMeta> = {}): ForeignKeyMeta {
  return {
    column: "user_id",
    referencedSchema: "public",
    referencedTable: "users",
    referencedColumn: "id",
    constraintName: "orders_user_id_fkey",
    ...overrides,
  };
}

describe("foreign key lookup", () => {
  it("finds FKs by exact column and case-insensitively for SQLite", () => {
    const keys = [
      foreignKey({
        column: "Tenant_ID",
        referencedSchema: null,
        referencedTable: "tenants",
        referencedColumn: "id",
        constraintName: null,
      }),
      foreignKey({
        column: "user_id",
        referencedTable: "users",
        referencedColumn: "id",
      }),
    ];

    expect(findForeignKeyForColumn(keys, "user_id", "postgres")?.referencedTable).toBe(
      "users",
    );
    expect(findForeignKeyForColumn(keys, "USER_ID", "postgres")).toBeNull();
    expect(findForeignKeyForColumn(keys, "user_id", "sqlite")?.referencedTable).toBe(
      "users",
    );
    expect(findForeignKeyForColumn(keys, "tenant_id", "sqlite")?.referencedTable).toBe(
      "tenants",
    );
  });

  it("maps foreign keys onto result columns using source column names", () => {
    const keys = [
      foreignKey({ column: "user_id" }),
      foreignKey({
        column: "parent_tenant",
        referencedTable: "tenants",
        referencedColumn: "tenant_id",
      }),
    ];
    const resolved = resolveResultForeignKeys(
      keys,
      ["id", "user_id", "parent_tenant", "email"],
      4,
      "postgres",
    );
    expect(resolved[0]).toBeNull();
    expect(resolved[1]?.referencedTable).toBe("users");
    expect(resolved[2]?.referencedColumn).toBe("tenant_id");
    expect(resolved[3]).toBeNull();
    expect(resolveResultForeignKeys(keys, null, 2, "postgres")).toEqual([null, null]);
  });

  it("formats display targets with optional schema qualification", () => {
    expect(formatForeignKeyTarget(foreignKey())).toBe("public.users");
    expect(
      formatForeignKeyTarget(foreignKey({ referencedSchema: null, referencedTable: "users" })),
    ).toBe("users");
  });
});

describe("foreign key lookup SQL generation", () => {
  it("preserves i64::MAX without converting through Number()", () => {
    expect(
      buildForeignKeyLookupSql(
        "postgres",
        foreignKey({ column: "id", referencedColumn: "id" }),
        { type: "i64", value: "9223372036854775807" },
      ),
    ).toBe(
      'SELECT * FROM "public"."users" WHERE "id" = 9223372036854775807 LIMIT 1;',
    );
    expect(
      buildForeignKeyLookupSql(
        "sqlite",
        foreignKey({
          referencedSchema: null,
          referencedTable: "users",
          referencedColumn: "id",
          constraintName: null,
        }),
        { type: "i64", value: "9223372036854775807" },
      ),
    ).toBe('SELECT * FROM "users" WHERE "id" = 9223372036854775807 LIMIT 1;');
  });

  it("escapes quoted literals, identifiers, and dialect booleans", () => {
    const postgresKey = foreignKey({
      referencedSchema: 'weird"schema',
      referencedTable: 'user"accounts',
      referencedColumn: 'email"col',
    });
    expect(
      buildForeignKeyLookupSql("postgres", postgresKey, {
        type: "text",
        value: "O'Reilly",
      }),
    ).toBe(
      'SELECT * FROM "weird""schema"."user""accounts" WHERE "email""col" = \'O\'\'Reilly\' LIMIT 1;',
    );
    expect(
      buildForeignKeyLookupSql("sqlite", foreignKey({ referencedSchema: null }), {
        type: "bool",
        value: true,
      }),
    ).toBe('SELECT * FROM "users" WHERE "id" = 1 LIMIT 1;');
  });

  it("returns null for NULL values and handles JSON/bytes raw text safely", () => {
    const nullValue: CellValue = { type: "null" };
    expect(buildForeignKeyLookupSql("postgres", foreignKey(), nullValue)).toBeNull();
    const json: CellValue = {
      type: "json",
      value: '{"id":9223372036854775807,"quote":"it\'s"}',
    };
    expect(buildForeignKeyLookupSql("postgres", foreignKey(), json)).toBe(
      'SELECT * FROM "public"."users" WHERE "id" = \'{"id":9223372036854775807,"quote":"it\'\'s"}\' LIMIT 1;',
    );
  });
});

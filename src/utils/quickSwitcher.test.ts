import { describe, expect, it } from "vitest";
import type { SchemaTreeNode } from "../types/ui";
import {
  buildRelationSelectSql,
  collectLoadedRelations,
  insertSqlSnippet,
  matchesQuickQuery,
} from "./quickSwitcher";

function node(
  id: string,
  kind: SchemaTreeNode["kind"],
  name: string,
  children?: SchemaTreeNode[],
): SchemaTreeNode {
  return {
    id,
    parentId: null,
    kind,
    name,
    detail: null,
    expandable: kind !== "column",
    children,
    childrenState: children ? "loaded" : "unloaded",
    error: null,
  };
}

describe("quick switcher helpers", () => {
  it("collects loaded relations with quoted qualified names", () => {
    const roots: SchemaTreeNode[] = [
      node("db", "database", "main", [
        node("folder", "folder", "Tables", [
          node("t1", "table", "users"),
          node("t2", "table", 'odd "name"'),
        ]),
        node("vfolder", "folder", "Views", [node("v1", "view", "active_users")]),
      ]),
      node("schema", "schema", "public", [
        node("mfolder", "folder", "Materialized Views", [
          node("m1", "materializedView", "stats"),
        ]),
      ]),
    ];

    expect(collectLoadedRelations(roots)).toEqual([
      {
        nodeId: "t1",
        name: "users",
        kind: "table",
        qualifiedName: '"main"."users"',
        detail: null,
      },
      {
        nodeId: "t2",
        name: 'odd "name"',
        kind: "table",
        qualifiedName: '"main"."odd ""name"""',
        detail: null,
      },
      {
        nodeId: "v1",
        name: "active_users",
        kind: "view",
        qualifiedName: '"main"."active_users"',
        detail: null,
      },
      {
        nodeId: "m1",
        name: "stats",
        kind: "materializedView",
        qualifiedName: '"public"."stats"',
        detail: null,
      },
    ]);
  });

  it("labels loaded relations with their database when inspecting multiple databases", () => {
    const roots: SchemaTreeNode[] = [
      node("schema", "schema", "public", [
        node("folder", "folder", "Tables", [
          node("invoices", "table", "invoices"),
        ]),
      ]),
    ];

    const labeled = collectLoadedRelations(roots, {
      databaseName: "billing",
      includeDatabase: true,
    });
    expect(labeled[0]).toMatchObject({
      qualifiedName: '"public"."invoices"',
      displayName: '"billing"."public"."invoices"',
      databaseName: "billing",
    });
    expect(
      matchesQuickQuery("billing.public.invoices", labeled[0].displayName, "table"),
    ).toBe(true);

    const unlabeled = collectLoadedRelations(roots, {
      databaseName: "billing",
      includeDatabase: false,
    });
    expect(unlabeled[0].displayName).toBe('"public"."invoices"');
  });

  it("matches tokens case-insensitively across fields", () => {
    expect(matchesQuickQuery("", "anything")).toBe(true);
    expect(matchesQuickQuery("USER", "users", "main")).toBe(true);
    expect(matchesQuickQuery("main user", '"main"."users"', "table")).toBe(true);
    expect(matchesQuickQuery("orders", '"main"."users"', "table")).toBe(false);
  });

  it("matches qualified names with or without identifier quotes", () => {
    const relation = ['"budget"."categories"', "table"];
    expect(matchesQuickQuery("budget.categories", ...relation)).toBe(true);
    expect(matchesQuickQuery("BUDGET.CATEGORIES", ...relation)).toBe(true);
    expect(matchesQuickQuery("budget.cat", ...relation)).toBe(true);
    expect(matchesQuickQuery('"budget"."categories"', ...relation)).toBe(true);
    expect(matchesQuickQuery('budget"."ca', ...relation)).toBe(true);
    expect(matchesQuickQuery("budget.orders", ...relation)).toBe(false);
  });

  it("builds relation select SQL and inserts snippets", () => {
    expect(buildRelationSelectSql('"public"."users"')).toBe(
      'SELECT * FROM "public"."users" LIMIT 100;',
    );
    expect(insertSqlSnippet("", '"public"."users"')).toBe('"public"."users"');
    expect(insertSqlSnippet("SELECT * FROM ", '"public"."users"')).toBe(
      'SELECT * FROM\n"public"."users"',
    );
  });
});

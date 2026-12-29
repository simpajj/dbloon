import type { SchemaTreeNode } from "../types/ui";
import { quoteIdentifier } from "./sql";

export type QuickRelation = {
  nodeId: string;
  name: string;
  kind: "table" | "view" | "materializedView";
  qualifiedName: string;
  detail: string | null;
};

const RELATION_KINDS: ReadonlySet<SchemaTreeNode["kind"]> = new Set([
  "table",
  "view",
  "materializedView",
]);

export function collectLoadedRelations(roots: SchemaTreeNode[]): QuickRelation[] {
  const relations: QuickRelation[] = [];
  const walk = (nodes: SchemaTreeNode[], ancestors: SchemaTreeNode[]): void => {
    for (const node of nodes) {
      if (RELATION_KINDS.has(node.kind)) {
        const qualifier = [...ancestors]
          .reverse()
          .find((ancestor) => ancestor.kind === "schema" || ancestor.kind === "database");
        const qualifiedName = qualifier
          ? `${quoteIdentifier(qualifier.name)}.${quoteIdentifier(node.name)}`
          : quoteIdentifier(node.name);
        relations.push({
          nodeId: node.id,
          name: node.name,
          kind: node.kind as QuickRelation["kind"],
          qualifiedName,
          detail: node.detail,
        });
      }
      if (node.children && node.children.length > 0) {
        walk(node.children, [...ancestors, node]);
      }
    }
  };
  walk(roots, []);
  return relations;
}

function stripIdentifierQuotes(value: string): string {
  // Quick-switcher results display qualified identifiers with double quotes
  // (e.g. `"budget"."categories"`). Match both the quoted display form and an
  // unquoted dotted form so typing `budget.categories` works naturally.
  return value.replace(/["`\[\]]/g, "");
}

/** Case-insensitive token matching across the supplied searchable fields. */
export function matchesQuickQuery(
  query: string,
  ...parts: Array<string | null | undefined>
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const rawHaystack = parts.filter(Boolean).join(" ").toLowerCase();
  const unquotedHaystack = stripIdentifierQuotes(rawHaystack);
  const tokens = needle
    .split(/\s+/)
    .map(stripIdentifierQuotes)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every(
    (token) => rawHaystack.includes(token) || unquotedHaystack.includes(token),
  );
}

export function buildRelationSelectSql(qualifiedName: string): string {
  return `SELECT * FROM ${qualifiedName} LIMIT 100;`;
}

/** Inserts SQL into an existing editor value (appending on a new line). */
export function insertSqlSnippet(currentSql: string, snippet: string): string {
  const trimmed = currentSql.trimEnd();
  if (trimmed.length === 0) return snippet;
  return `${trimmed}\n${snippet}`;
}

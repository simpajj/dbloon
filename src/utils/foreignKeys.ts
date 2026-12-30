import type { CellValue, DbDriver, ForeignKeyMeta } from "../bindings";
import { formatSqlLiteral, formatSqlTableName } from "./copySql";
import { quoteIdentifier } from "./sql";

/**
 * Finds the foreign key for a source column. PostgreSQL identifiers are
 * case-sensitive; SQLite identifiers are matched case-insensitively because
 * catalog names and query/result column names may differ in case.
 */
export function findForeignKeyForColumn(
  foreignKeys: readonly ForeignKeyMeta[],
  columnName: string,
  driver: DbDriver,
): ForeignKeyMeta | null {
  const exact = foreignKeys.find((foreignKey) => foreignKey.column === columnName);
  if (exact) return exact;
  if (driver === "sqlite") {
    const lower = columnName.toLowerCase();
    return (
      foreignKeys.find((foreignKey) => foreignKey.column.toLowerCase() === lower) ??
      null
    );
  }
  return null;
}

/**
 * Resolves the source FK for each result column using the table-to-result
 * column mapping from `src/utils/editability.ts`.
 */
export function resolveResultForeignKeys(
  foreignKeys: readonly ForeignKeyMeta[],
  sourceColumns: readonly string[] | null | undefined,
  resultColumnCount: number,
  driver: DbDriver,
): Array<ForeignKeyMeta | null> {
  if (!sourceColumns) {
    return new Array<ForeignKeyMeta | null>(resultColumnCount).fill(null);
  }
  const result: Array<ForeignKeyMeta | null> = new Array<ForeignKeyMeta | null>(
    resultColumnCount,
  ).fill(null);
  for (let index = 0; index < resultColumnCount; index += 1) {
    const sourceColumn = sourceColumns[index];
    if (sourceColumn === undefined) continue;
    result[index] = findForeignKeyForColumn(foreignKeys, sourceColumn, driver);
  }
  return result;
}

export function formatForeignKeyTarget(foreignKey: ForeignKeyMeta): string {
  const schema = foreignKey.referencedSchema?.trim();
  return schema
    ? `${schema}.${foreignKey.referencedTable}`
    : foreignKey.referencedTable;
}

/**
 * Builds a lossless, quoted lookup query for a foreign-key cell value.
 * Returns `null` for `NULL` (there is no referenced row to fetch).
 */
export function buildForeignKeyLookupSql(
  driver: DbDriver,
  foreignKey: ForeignKeyMeta,
  value: CellValue,
): string | null {
  if (value.type === "null") return null;
  const table = formatSqlTableName({
    schema: foreignKey.referencedSchema,
    name: foreignKey.referencedTable,
  });
  const column = quoteIdentifier(foreignKey.referencedColumn);
  const literal = formatSqlLiteral(driver, value);
  return `SELECT * FROM ${table} WHERE ${column} = ${literal} LIMIT 1;`;
}

import { useEffect, useState } from "react";
import type { ForeignKeyMeta } from "../bindings";
import { normalizeAppError } from "../api/invoke";
import { getForeignKeys } from "../stores/schemaTree";

const EMPTY_FOREIGN_KEYS: ForeignKeyMeta[] = [];

type LookupState = {
  key: string;
  foreignKeys: ForeignKeyMeta[];
  error: string | null;
} | null;

/**
 * Loads (and caches) foreign-key metadata for the relation backing a result
 * set. Shares the schema store's per-(connection, database, schema, table)
 * cache so repeated peeks/grid renders do not re-query the catalog.
 */
export function useTableForeignKeys(params: {
  connectionId: string | null;
  databaseName: string | null;
  schema: string | null;
  table: string | null;
  running: boolean;
}): {
  loading: boolean;
  foreignKeys: ForeignKeyMeta[];
  error: string | null;
} {
  const { connectionId, databaseName, schema, table, running } = params;
  const key =
    connectionId && table
      ? `${connectionId}\u0000${databaseName ?? ""}\u0000${schema ?? ""}\u0000${table}`
      : null;
  const [lookup, setLookup] = useState<LookupState>(null);

  useEffect(() => {
    if (!connectionId || !table || running) return;
    let cancelled = false;
    getForeignKeys(connectionId, schema, table, databaseName)
      .then((foreignKeys) => {
        if (!cancelled) {
          setLookup({
            key: `${connectionId}\u0000${databaseName ?? ""}\u0000${schema ?? ""}\u0000${table}`,
            foreignKeys,
            error: null,
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLookup({
            key: `${connectionId}\u0000${databaseName ?? ""}\u0000${schema ?? ""}\u0000${table}`,
            foreignKeys: EMPTY_FOREIGN_KEYS,
            error: normalizeAppError(error).message,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, databaseName, schema, table, running]);

  if (!key || running) {
    return { loading: false, foreignKeys: EMPTY_FOREIGN_KEYS, error: null };
  }
  const active = lookup?.key === key ? lookup : null;
  return {
    loading: active === null,
    foreignKeys: active?.foreignKeys ?? EMPTY_FOREIGN_KEYS,
    error: active?.error ?? null,
  };
}

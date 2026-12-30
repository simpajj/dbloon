import { useEffect, useMemo, useState } from "react";
import type { ColumnMeta, DbDriver, RelationInfo } from "../bindings";
import { normalizeAppError } from "../api/invoke";
import { useConnectionsStore } from "../stores/connections";
import { getRelationInfo } from "../stores/schemaTree";
import {
  READ_ONLY_CONNECTION_REASON,
  analyzeSelectForEditing,
  resolveTableEditability,
  type EditabilityTarget,
} from "../utils/editability";

export type EditabilityTable = {
  schema: string | null;
  name: string;
  pkColumns: string[];
};

export type EditabilityState = {
  editable: boolean;
  loading: boolean;
  reason: string;
  target: EditabilityTarget | null;
  table: EditabilityTable | null;
};

type LookupState = { key: string; info?: RelationInfo; error?: string } | null;

/**
 * Determines whether the result grid for a tab may be edited inline:
 * the executed statement must be a simple single-table SELECT and the
 * resolved base table's full primary key must be present in the result.
 */
export function useTabEditability(params: {
  connectionId: string | null;
  databaseName: string | null;
  sql: string | null;
  columns: ColumnMeta[];
  running: boolean;
}): EditabilityState {
  const { connectionId, databaseName, sql, columns, running } = params;
  const driver: DbDriver = useConnectionsStore((state) => {
    if (!connectionId) return "postgres";
    return state.configs.find((config) => config.id === connectionId)?.driver ?? "postgres";
  });
  const connectionReadOnly = useConnectionsStore((state) => {
    if (!connectionId) return false;
    const config = state.configs.find((item) => item.id === connectionId);
    return !!(
      config?.readOnly || state.sessions[connectionId]?.readOnly
    );
  });
  const analysis = useMemo(() => (sql ? analyzeSelectForEditing(sql) : null), [sql]);
  const tableKey =
    analysis?.ok && connectionId
      ? `${connectionId}\u0000${analysis.select.schema ?? ""}\u0000${analysis.select.table}`
      : null;
  const [lookup, setLookup] = useState<LookupState>(null);

  useEffect(() => {
    if (!analysis?.ok || !connectionId || running || connectionReadOnly) return;
    const key = `${connectionId}\u0000${analysis.select.schema ?? ""}\u0000${analysis.select.table}`;
    let cancelled = false;
    getRelationInfo(
      connectionId,
      analysis.select.schema,
      analysis.select.table,
      databaseName,
    )
      .then((info) => {
        if (!cancelled) setLookup({ key, info });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLookup({ key, error: normalizeAppError(error).message });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [analysis, connectionId, databaseName, running, connectionReadOnly]);

  const activeLookup = lookup && lookup.key === tableKey ? lookup : null;
  const provisionalTable: EditabilityTable | null =
    analysis?.ok
      ? {
          schema: analysis.select.schema,
          name: analysis.select.table,
          pkColumns: [],
        }
      : null;
  const resolvedTable: EditabilityTable | null = activeLookup?.info
    ? {
        schema: activeLookup.info.schema,
        name: activeLookup.info.name,
        pkColumns: activeLookup.info.columns
          .filter((column) => column.primaryKey)
          .map((column) => column.name),
      }
    : provisionalTable;

  if (connectionReadOnly) {
    return {
      editable: false,
      loading: false,
      reason: READ_ONLY_CONNECTION_REASON,
      target: null,
      table: resolvedTable,
    };
  }
  if (!sql) {
    return {
      editable: false,
      loading: false,
      reason: "No SELECT query has been executed.",
      target: null,
      table: null,
    };
  }
  if (!analysis) {
    return {
      editable: false,
      loading: false,
      reason: "No SELECT query has been executed.",
      target: null,
      table: null,
    };
  }
  if (!analysis.ok) {
    return {
      editable: false,
      loading: false,
      reason: analysis.reason,
      target: null,
      table: null,
    };
  }
  if (running) {
    return {
      editable: false,
      loading: true,
      reason: "Waiting for the query to finish before checking editability…",
      target: null,
      table: resolvedTable,
    };
  }
  if (!connectionId) {
    return {
      editable: false,
      loading: false,
      reason: "No connection is selected for this tab.",
      target: null,
      table: resolvedTable,
    };
  }

  if (!activeLookup) {
    return {
      editable: false,
      loading: true,
      reason: "Verifying table primary key metadata…",
      target: null,
      table: resolvedTable,
    };
  }
  if (activeLookup.error) {
    return {
      editable: false,
      loading: false,
      reason: `Could not verify table primary key: ${activeLookup.error}`,
      target: null,
      table: resolvedTable,
    };
  }
  if (!activeLookup.info) {
    return {
      editable: false,
      loading: true,
      reason: "Verifying table primary key metadata…",
      target: null,
      table: resolvedTable,
    };
  }

  const result = resolveTableEditability(
    analysis.select,
    columns,
    activeLookup.info,
    driver,
    connectionReadOnly,
  );
  if (!result.editable) {
    return {
      editable: false,
      loading: false,
      reason: result.reason,
      target: null,
      table: resolvedTable,
    };
  }
  return {
    editable: true,
    loading: false,
    reason: `Editable base table '${activeLookup.info.name}' · primary key: ${result.target.pkColumns.join(", ")}`,
    target: result.target,
    table: resolvedTable,
  };
}

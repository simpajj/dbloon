import { useEffect, useMemo, useState } from "react";
import type { ColumnMeta, DbDriver, RelationInfo } from "../bindings";
import { normalizeAppError } from "../api/invoke";
import { useConnectionsStore } from "../stores/connections";
import { getRelationInfo } from "../stores/schemaTree";
import {
  analyzeSelectForEditing,
  resolveTableEditability,
  type EditabilityTarget,
} from "../utils/editability";

export type EditabilityState = {
  editable: boolean;
  loading: boolean;
  reason: string;
  target: EditabilityTarget | null;
};

type LookupState = { key: string; info?: RelationInfo; error?: string } | null;

/**
 * Determines whether the result grid for a tab may be edited inline:
 * the executed statement must be a simple single-table SELECT and the
 * resolved base table's full primary key must be present in the result.
 */
export function useTabEditability(params: {
  connectionId: string | null;
  sql: string | null;
  columns: ColumnMeta[];
  running: boolean;
}): EditabilityState {
  const { connectionId, sql, columns, running } = params;
  const driver: DbDriver = useConnectionsStore((state) => {
    if (!connectionId) return "postgres";
    return state.configs.find((config) => config.id === connectionId)?.driver ?? "postgres";
  });
  const analysis = useMemo(() => (sql ? analyzeSelectForEditing(sql) : null), [sql]);
  const tableKey =
    analysis?.ok && connectionId
      ? `${connectionId}\u0000${analysis.select.schema ?? ""}\u0000${analysis.select.table}`
      : null;
  const [lookup, setLookup] = useState<LookupState>(null);

  useEffect(() => {
    if (!analysis?.ok || !connectionId || running) return;
    const key = `${connectionId}\u0000${analysis.select.schema ?? ""}\u0000${analysis.select.table}`;
    let cancelled = false;
    getRelationInfo(connectionId, analysis.select.schema, analysis.select.table)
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
  }, [analysis, connectionId, running]);

  if (!sql) {
    return {
      editable: false,
      loading: false,
      reason: "No SELECT query has been executed.",
      target: null,
    };
  }
  if (!analysis) {
    return {
      editable: false,
      loading: false,
      reason: "No SELECT query has been executed.",
      target: null,
    };
  }
  if (!analysis.ok) {
    return { editable: false, loading: false, reason: analysis.reason, target: null };
  }
  if (running) {
    return {
      editable: false,
      loading: true,
      reason: "Waiting for the query to finish before checking editability…",
      target: null,
    };
  }
  if (!connectionId) {
    return {
      editable: false,
      loading: false,
      reason: "No connection is selected for this tab.",
      target: null,
    };
  }

  const activeLookup = lookup && lookup.key === tableKey ? lookup : null;
  if (!activeLookup) {
    return {
      editable: false,
      loading: true,
      reason: "Verifying table primary key metadata…",
      target: null,
    };
  }
  if (activeLookup.error) {
    return {
      editable: false,
      loading: false,
      reason: `Could not verify table primary key: ${activeLookup.error}`,
      target: null,
    };
  }
  if (!activeLookup.info) {
    return {
      editable: false,
      loading: true,
      reason: "Verifying table primary key metadata…",
      target: null,
    };
  }

  const result = resolveTableEditability(
    analysis.select,
    columns,
    activeLookup.info,
    driver,
  );
  if (!result.editable) {
    return { editable: false, loading: false, reason: result.reason, target: null };
  }
  return {
    editable: true,
    loading: false,
    reason: `Editable base table '${activeLookup.info.name}' · primary key: ${result.target.pkColumns.join(", ")}`,
    target: result.target,
  };
}

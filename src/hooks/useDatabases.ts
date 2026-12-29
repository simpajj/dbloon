import { useCallback, useEffect, useState } from "react";
import type { AppError, ConnectionId, DbDriver } from "../bindings";
import { listDatabases } from "../api/connections";
import { normalizeAppError } from "../api/invoke";

export function useDatabases(params: {
  connectionId: ConnectionId | null;
  driver: DbDriver;
  connected: boolean;
  effectiveDatabase: string | null;
}): {
  databases: string[];
  /** Databases returned by the backend, without the synthetic current option. */
  serverDatabases: string[];
  loading: boolean;
  error: AppError | null;
  reload: () => void;
} {
  const { connectionId, driver, connected, effectiveDatabase } = params;
  const [databases, setDatabases] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (driver === "sqlite") {
      setDatabases(["main"]);
      setLoading(false);
      setError(null);
      return;
    }
    if (!connectionId || !connected) {
      setDatabases([]);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    listDatabases(connectionId)
      .then((names) => {
        if (cancelled) return;
        setDatabases(names);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setError(normalizeAppError(caught));
        setDatabases([]);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, driver, connected, reloadKey]);

  const withEffective = (() => {
    const list = [...databases];
    if (effectiveDatabase && !list.includes(effectiveDatabase)) {
      list.unshift(effectiveDatabase);
    }
    if (driver === "sqlite" && !list.includes("main")) {
      list.unshift("main");
    }
    return list;
  })();

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  return {
    databases: withEffective,
    serverDatabases: databases,
    loading,
    error,
    reload,
  };
}

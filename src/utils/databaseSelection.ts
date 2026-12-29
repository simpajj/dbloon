import type { ConnectionConfig, ConnectionId } from "../bindings";
import { useConnectionsStore } from "../stores/connections";
import { useSchemaTreeStore } from "../stores/schemaTree";

export function configuredDatabaseName(
  config: ConnectionConfig | null | undefined,
): string | null {
  if (!config) return null;
  if (config.driver === "sqlite") return "main";
  const database = config.database.trim();
  return database.length > 0 ? database : null;
}

/**
 * Returns the database currently inspected in the Schema sidebar for a
 * connection. Falls back to the connection's configured database (and `main`
 * for SQLite) when no explicit sidebar selection has been recorded.
 */
export function selectedSidebarDatabase(
  connectionId: ConnectionId | null,
): string | null {
  if (!connectionId) return null;
  const config = useConnectionsStore
    .getState()
    .configs.find((item) => item.id === connectionId);
  if (!config) return null;
  if (config.driver === "sqlite") return "main";
  const selected =
    useSchemaTreeStore.getState().selectedDatabaseByConnection[connectionId];
  if (selected && selected.trim().length > 0) return selected;
  return configuredDatabaseName(config);
}

import type { ConnectionId } from "../bindings";

export type TabLabelSource = {
  title: string;
  customTitle: string | null;
  connectionId: ConnectionId | null;
};

export type TabConnectionBadgeKind = "connected" | "disconnected" | "unbound" | "missing";

export type TabConnectionBadge = {
  label: string;
  kind: TabConnectionBadgeKind;
  disconnected: boolean;
};

/** Returns the custom title when set, otherwise the default query title. */
export function tabDisplayTitle(
  tab: Pick<TabLabelSource, "title" | "customTitle">,
): string {
  const custom = tab.customTitle?.trim();
  return custom ? custom : tab.title;
}

/**
 * Connection badge text/state for a tab. The badge always names the
 * connection (never the database); unbound tabs show `Unbound`.
 */
export function tabConnectionBadge(
  connectionId: ConnectionId | null,
  connectionName: string | null | undefined,
  connected: boolean,
): TabConnectionBadge {
  if (!connectionId) {
    return { label: "Unbound", kind: "unbound", disconnected: false };
  }
  const name = connectionName?.trim();
  if (!name) {
    return { label: "Missing connection", kind: "missing", disconnected: true };
  }
  if (!connected) {
    return { label: name, kind: "disconnected", disconnected: true };
  }
  return { label: name, kind: "connected", disconnected: false };
}

/** Full single-line tab label, e.g. `Orders · localhost` or `Query 1 · Unbound`. */
export function formatTabLabel(
  tab: TabLabelSource,
  connectionName: string | null | undefined,
  connected = true,
): string {
  const badge = tabConnectionBadge(tab.connectionId, connectionName, connected);
  return `${tabDisplayTitle(tab)} · ${badge.label}`;
}

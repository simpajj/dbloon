import type { TabConnectionBadgeKind } from "./tabs";

export type TabSwitcherItem = {
  id: string;
  title: string;
  connectionLabel: string;
  connectionStatus: TabConnectionBadgeKind;
  databaseName: string | null;
};

export const TAB_SWITCHER_FILTER_THRESHOLD = 10;

export function shouldShowTabSwitcherFilter(tabCount: number): boolean {
  return tabCount > TAB_SWITCHER_FILTER_THRESHOLD;
}

/** Case-insensitive token matching over tab title, connection, and database. */
export function filterTabSwitcherItems(
  items: TabSwitcherItem[],
  query: string,
): TabSwitcherItem[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;
  return items.filter((item) => {
    const haystack = [
      item.title,
      item.connectionLabel,
      item.databaseName ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

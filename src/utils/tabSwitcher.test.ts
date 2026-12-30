import { describe, expect, it } from "vitest";
import {
  filterTabSwitcherItems,
  shouldShowTabSwitcherFilter,
  TAB_SWITCHER_FILTER_THRESHOLD,
  type TabSwitcherItem,
} from "./tabSwitcher";

const items: TabSwitcherItem[] = [
  {
    id: "tab-1",
    title: "Orders report",
    connectionLabel: "localhost",
    connectionStatus: "connected",
    databaseName: "budget",
  },
  {
    id: "tab-2",
    title: "Query 2",
    connectionLabel: "prod-primary",
    connectionStatus: "disconnected",
    databaseName: "billing",
  },
  {
    id: "tab-3",
    title: "Unbound scratchpad",
    connectionLabel: "Unbound",
    connectionStatus: "unbound",
    databaseName: null,
  },
];

describe("tab overflow switcher", () => {
  it("shows the filter input only above the tab threshold", () => {
    expect(TAB_SWITCHER_FILTER_THRESHOLD).toBe(10);
    expect(shouldShowTabSwitcherFilter(0)).toBe(false);
    expect(shouldShowTabSwitcherFilter(10)).toBe(false);
    expect(shouldShowTabSwitcherFilter(11)).toBe(true);
  });

  it("returns all items for a blank query", () => {
    expect(filterTabSwitcherItems(items, "")).toEqual(items);
    expect(filterTabSwitcherItems(items, "   ")).toEqual(items);
  });

  it("filters case-insensitively by title, connection, and database", () => {
    expect(filterTabSwitcherItems(items, "ORDERS").map((item) => item.id)).toEqual([
      "tab-1",
    ]);
    expect(
      filterTabSwitcherItems(items, "prod-primary").map((item) => item.id),
    ).toEqual(["tab-2"]);
    expect(
      filterTabSwitcherItems(items, "billing").map((item) => item.id),
    ).toEqual(["tab-2"]);
    expect(
      filterTabSwitcherItems(items, "unbound").map((item) => item.id),
    ).toEqual(["tab-3"]);
  });

  it("matches all whitespace-separated tokens and preserves tab order", () => {
    expect(
      filterTabSwitcherItems(items, "localhost budget").map((item) => item.id),
    ).toEqual(["tab-1"]);
    expect(filterTabSwitcherItems(items, "orders billing")).toEqual([]);
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceTab } from "../bindings";
import { useQueriesStore } from "./queries";

function savedTab(overrides: Partial<WorkspaceTab> = {}): WorkspaceTab {
  return {
    id: "tab-saved-1",
    title: "Query 4",
    customTitle: "Orders",
    sql: "SELECT * FROM orders",
    connectionId: "conn-1",
    databaseName: "analytics",
    workbookId: "wb-1",
    workbookQueryId: "wq-1",
    sortOrder: 0,
    isActive: true,
    cursorOffset: 12,
    updatedAt: 10,
    ...overrides,
  };
}

describe("tab database switcher and workspace state", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: "" });
  });

  it("tracks per-tab database selection independent of connection", () => {
    const tabA = useQueriesStore.getState().createTab("conn-1", "SELECT 1", {
      databaseName: "app",
    });
    const tabB = useQueriesStore.getState().createTab("conn-1", "SELECT 2", {
      databaseName: "app",
    });

    useQueriesStore.getState().setTabDatabase(tabA, "analytics");

    let tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === tabA)?.databaseName).toBe("analytics");
    expect(tabs.find((tab) => tab.id === tabB)?.databaseName).toBe("app");

    // Switching connections resets the tab database to the new connection's default.
    useQueriesStore.getState().setTabConnection(tabA, "conn-2", "warehouse");
    tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === tabA)?.connectionId).toBe("conn-2");
    expect(tabs.find((tab) => tab.id === tabA)?.databaseName).toBe("warehouse");

    // Query requests carry the selected tab database.
    const started = useQueriesStore.getState().beginQuery(tabA, "SELECT 3");
    expect(started?.request.databaseName).toBe("warehouse");
  });

  it("supports custom tab titles and preserves them separately from connection label", () => {
    const tabId = useQueriesStore.getState().createTab("conn-1");
    useQueriesStore.getState().setTabCustomTitle(tabId, "  Monthly report  ");
    expect(useQueriesStore.getState().tabs[0].customTitle).toBe("Monthly report");
    useQueriesStore.getState().setTabCustomTitle(tabId, "   ");
    expect(useQueriesStore.getState().tabs[0].customTitle).toBeNull();
  });

  it("restores saved tabs in order with metadata, linkage, and active tab", () => {
    const first = savedTab({ id: "tab-a", title: "Query 2", isActive: false, sortOrder: 0 });
    const second = savedTab({
      id: "tab-b",
      title: "Query 3",
      customTitle: null,
      connectionId: null,
      databaseName: null,
      isActive: true,
      sortOrder: 1,
    });
    useQueriesStore.getState().restoreTabs([first, second]);

    const state = useQueriesStore.getState();
    expect(state.tabs.map((tab) => tab.id)).toEqual(["tab-a", "tab-b"]);
    expect(state.activeTabId).toBe("tab-b");
    const restored = state.tabs[0];
    expect(restored.customTitle).toBe("Orders");
    expect(restored.databaseName).toBe("analytics");
    expect(restored.workbookId).toBe("wb-1");
    expect(restored.workbookQueryId).toBe("wq-1");
    expect(restored.workbookSavedSql).toBe("SELECT * FROM orders");
    expect(restored.batches).toEqual([]);
    expect(restored.running).toBe(false);

    // New tabs continue after the restored title sequence.
    useQueriesStore.getState().createTab(null);
    expect(useQueriesStore.getState().tabs.at(-1)?.title).toBe("Query 4");
  });

  it("reorders tabs and moves the active tab selection", () => {
    const a = useQueriesStore.getState().createTab("conn-1");
    const b = useQueriesStore.getState().createTab("conn-1");
    const c = useQueriesStore.getState().createTab("conn-1");
    useQueriesStore.getState().moveTab(c, 0);
    expect(useQueriesStore.getState().tabs.map((tab) => tab.id)).toEqual([c, a, b]);
    useQueriesStore.getState().setActiveTab(a);
    expect(useQueriesStore.getState().activeTabId).toBe(a);
  });

  it("syncs only unbound tabs when a connection is selected", () => {
    const unbound = useQueriesStore.getState().createTab(null);
    const bound = useQueriesStore.getState().createTab("conn-existing");
    useQueriesStore.getState().syncConnection("conn-active");
    const tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === unbound)?.connectionId).toBe("conn-active");
    expect(tabs.find((tab) => tab.id === bound)?.connectionId).toBe("conn-existing");
  });
});

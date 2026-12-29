import { beforeEach, describe, expect, it } from "vitest";
import type { Workbook, WorkbookQuery, WorkspaceTab } from "../bindings";
import { openWorkbookQueryInTab } from "../utils/workbookTabs";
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
    useQueriesStore.setState({ tabs: [], activeTabId: null });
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

  it("allows closing the last tab to leave an empty workspace", () => {
    const tabId = useQueriesStore.getState().createTab("conn-1", "SELECT 1");
    expect(useQueriesStore.getState().closeTab(tabId)).toBeNull();
    const state = useQueriesStore.getState();
    expect(state.tabs).toEqual([]);
    expect(state.activeTabId).toBeNull();

    // Restoring an empty saved workspace must also stay empty.
    useQueriesStore.getState().restoreTabs([savedTab()]);
    expect(useQueriesStore.getState().tabs).toHaveLength(1);
    useQueriesStore.getState().restoreTabs([]);
    expect(useQueriesStore.getState().tabs).toEqual([]);
    expect(useQueriesStore.getState().activeTabId).toBeNull();
  });

  it("focuses an already-open workbook query instead of duplicating it", () => {
    const workbook: Workbook = {
      id: "wb-1",
      name: "Reports",
      createdAt: 1,
      updatedAt: 1,
    };
    const query: WorkbookQuery = {
      id: "wq-1",
      workbookId: "wb-1",
      title: "Orders",
      sql: "SELECT * FROM orders",
      sortOrder: 0,
      updatedAt: 1,
    };
    const existingTabId = useQueriesStore.getState().createTab(
      "conn-1",
      "SELECT * FROM orders -- unsaved edit",
      {
        databaseName: "analytics",
        workbookId: workbook.id,
        workbookQueryId: query.id,
        workbookSavedSql: query.sql,
      },
    );
    const otherTabId = useQueriesStore.getState().createTab("conn-1", "SELECT 2");
    useQueriesStore.getState().setActiveTab(otherTabId);

    const focusedId = openWorkbookQueryInTab(workbook, query);

    const state = useQueriesStore.getState();
    expect(focusedId).toBe(existingTabId);
    expect(state.activeTabId).toBe(existingTabId);
    expect(state.tabs).toHaveLength(2);
    expect(state.tabs.find((tab) => tab.id === existingTabId)?.sql).toBe(
      "SELECT * FROM orders -- unsaved edit",
    );
  });

  it("opens a new linked tab when no matching workbook query is open", () => {
    const workbook: Workbook = {
      id: "wb-1",
      name: "Reports",
      createdAt: 1,
      updatedAt: 1,
    };
    const query: WorkbookQuery = {
      id: "wq-2",
      workbookId: "wb-1",
      title: "Users",
      sql: "SELECT * FROM users",
      sortOrder: 1,
      updatedAt: 1,
    };
    const existingTabId = useQueriesStore.getState().createTab("conn-1");
    const openedId = openWorkbookQueryInTab(workbook, query);

    const state = useQueriesStore.getState();
    expect(openedId).not.toBe(existingTabId);
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe(openedId);
    const opened = state.tabs.find((tab) => tab.id === openedId);
    expect(opened?.workbookId).toBe(workbook.id);
    expect(opened?.workbookQueryId).toBe(query.id);
    expect(opened?.workbookSavedSql).toBe(query.sql);
    expect(opened?.sql).toBe(query.sql);
  });
});

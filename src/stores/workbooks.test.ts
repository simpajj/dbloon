import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workbook, WorkbookQuery } from "../bindings";

const mocks = vi.hoisted(() => ({
  workbookList: vi.fn(),
  workbookListQueries: vi.fn(),
  workbookCreate: vi.fn(),
  workbookRename: vi.fn(),
  workbookDelete: vi.fn(),
  workbookSaveQuery: vi.fn(),
  workbookUpdateQuery: vi.fn(),
  workbookDeleteQuery: vi.fn(),
  workbookReorderQueries: vi.fn(),
}));

vi.mock("../api/workbooks", () => mocks);

import { useWorkbooksStore } from "./workbooks";

const wb: Workbook = {
  id: "wb-1",
  name: "Reports",
  createdAt: 1,
  updatedAt: 1,
};

function query(id: string, title: string, sortOrder: number): WorkbookQuery {
  return {
    id,
    workbookId: "wb-1",
    title,
    sql: `SELECT '${id}'`,
    sortOrder,
    updatedAt: 1,
  };
}

describe("workbooks store", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    useWorkbooksStore.setState({
      workbooks: [],
      queriesByWorkbook: {},
      loaded: false,
      loading: false,
      error: null,
    });
  });

  it("loads workbooks with their saved queries", async () => {
    mocks.workbookList.mockResolvedValue([wb]);
    mocks.workbookListQueries.mockResolvedValue([query("q-1", "Users", 0)]);

    await useWorkbooksStore.getState().load();

    const state = useWorkbooksStore.getState();
    expect(state.loaded).toBe(true);
    expect(state.workbooks).toEqual([wb]);
    expect(state.queriesByWorkbook["wb-1"]).toHaveLength(1);
    expect(state.getQuery("wb-1", "q-1")?.title).toBe("Users");
  });

  it("creates, renames, and cascades deletes locally", async () => {
    mocks.workbookCreate.mockResolvedValue({ ...wb, id: "wb-2", name: "Ops" });
    mocks.workbookRename.mockResolvedValue({ ...wb, id: "wb-2", name: "Operations" });
    mocks.workbookDelete.mockResolvedValue(true);

    await useWorkbooksStore.getState().createWorkbook("Ops");
    expect(useWorkbooksStore.getState().workbooks[0].name).toBe("Ops");
    expect(useWorkbooksStore.getState().queriesByWorkbook["wb-2"]).toEqual([]);

    await useWorkbooksStore.getState().renameWorkbook("wb-2", "Operations");
    expect(useWorkbooksStore.getState().workbooks[0].name).toBe("Operations");

    useWorkbooksStore.setState({
      queriesByWorkbook: { "wb-2": [query("q-2", "Run", 0)] },
    });
    await useWorkbooksStore.getState().deleteWorkbook("wb-2");
    expect(useWorkbooksStore.getState().workbooks).toEqual([]);
    expect(useWorkbooksStore.getState().queriesByWorkbook["wb-2"]).toBeUndefined();
  });

  it("saves, updates, reorders, and deletes workbook queries", async () => {
    useWorkbooksStore.setState({
      workbooks: [wb],
      queriesByWorkbook: { "wb-1": [] },
      loaded: true,
    });
    mocks.workbookSaveQuery.mockResolvedValue(query("q-1", "Users", 0));
    await useWorkbooksStore.getState().saveQuery("wb-1", "Users", "SELECT 1");
    expect(useWorkbooksStore.getState().queriesByWorkbook["wb-1"][0].id).toBe("q-1");

    mocks.workbookUpdateQuery.mockResolvedValue({
      ...query("q-1", "Users", 0),
      sql: "SELECT 2",
    });
    await useWorkbooksStore
      .getState()
      .updateQuery("q-1", { sql: "SELECT 2" });
    expect(useWorkbooksStore.getState().getQuery("wb-1", "q-1")?.sql).toBe("SELECT 2");

    useWorkbooksStore.setState({
      queriesByWorkbook: {
        "wb-1": [query("q-1", "Users", 0), query("q-2", "Orders", 1)],
      },
    });
    mocks.workbookReorderQueries.mockResolvedValue(undefined);
    await useWorkbooksStore
      .getState()
      .reorderQueries("wb-1", ["q-2", "q-1"]);
    expect(
      useWorkbooksStore.getState().queriesByWorkbook["wb-1"].map((item) => item.id),
    ).toEqual(["q-2", "q-1"]);

    mocks.workbookDeleteQuery.mockResolvedValue(true);
    await useWorkbooksStore.getState().deleteQuery("wb-1", "q-2");
    expect(useWorkbooksStore.getState().queriesByWorkbook["wb-1"].map((item) => item.id)).toEqual([
      "q-1",
    ]);
  });

  it("records structured API failures", async () => {
    mocks.workbookCreate.mockRejectedValue({
      code: "storageFailed",
      message: "disk full",
    });
    await expect(
      useWorkbooksStore.getState().createWorkbook("Broken"),
    ).rejects.toMatchObject({ code: "storageFailed" });
    expect(useWorkbooksStore.getState().error?.message).toBe("disk full");
  });
});

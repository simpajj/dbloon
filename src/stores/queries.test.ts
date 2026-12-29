import { beforeEach, describe, expect, it } from "vitest";
import type { CellValue, QueryBatch } from "../bindings";
import { editKey } from "../utils/edits";
import { useQueriesStore } from "./queries";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });

describe("staged edits in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: "" });
  });

  it("stages, reverts, discards, and applies committed edits", () => {
    const tabId = useQueriesStore.getState().createTab("conn-1");
    const batch: QueryBatch = {
      queryId: "q1",
      batchIndex: 0,
      rows: [
        [i64("1"), text("a")],
        [i64("2"), text("b")],
      ],
    };
    useQueriesStore.setState((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId ? { ...tab, columns: [], batches: [batch], rowCount: 2 } : tab,
      ),
    }));

    const store = useQueriesStore.getState();
    store.stageEdit(tabId, 0, 1, text("a"), text("A-new"));
    store.stageEdit(tabId, 1, 1, text("b"), text("B-new"));
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits[editKey(0, 1)]?.value).toEqual(text("A-new"));
    expect(tab?.edits[editKey(1, 1)]?.value).toEqual(text("B-new"));

    useQueriesStore.getState().setReviewOpen(tabId, true);
    expect(
      useQueriesStore.getState().tabs.find((item) => item.id === tabId)?.reviewOpen,
    ).toBe(true);

    // Escape/cell revert removes just that staged edit.
    useQueriesStore.getState().revertEdit(tabId, 0, 1);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits[editKey(0, 1)]).toBeUndefined();
    expect(tab?.edits[editKey(1, 1)]).toBeDefined();

    // Staging the original value again is also a revert.
    useQueriesStore.getState().stageEdit(tabId, 1, 1, text("b"), text("b"));
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(Object.keys(tab?.edits ?? {})).toHaveLength(0);
    // Review closes automatically when the last edit is reverted.
    expect(tab?.reviewOpen).toBe(false);

    useQueriesStore.getState().stageEdit(tabId, 0, 1, text("a"), text("A-new"));
    useQueriesStore.getState().stageEdit(tabId, 1, 1, text("b"), text("B-new"));
    useQueriesStore.getState().applyCommittedEdits(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits).toEqual({});
    expect(tab?.reviewOpen).toBe(false);
    expect(tab?.batches[0].rows[0][1]).toEqual(text("A-new"));
    expect(tab?.batches[0].rows[1][1]).toEqual(text("B-new"));
    // Untouched cells and values remain intact.
    expect(tab?.batches[0].rows[0][0]).toEqual(i64("1"));

    useQueriesStore.getState().stageEdit(tabId, 0, 1, text("A-new"), text("discard-me"));
    useQueriesStore.getState().discardEdits(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits).toEqual({});
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import type { CellValue, QueryBatch } from "../bindings";
import type { ExplainPlan } from "../utils/explain";
import { editKey } from "../utils/edits";
import { useQueriesStore } from "./queries";

const i64 = (value: string): CellValue => ({ type: "i64", value });
const text = (value: string): CellValue => ({ type: "text", value });

describe("staged edits in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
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

describe("explain state in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("keeps result state while explaining and stores the parsed plan separately", () => {
    const tabId = useQueriesStore.getState().createTab("conn-1");
    const columns = [{ name: "id", typeName: "int8", typeOid: 20, nullable: false, primaryKey: true }];
    const batch: QueryBatch = {
      queryId: "q1",
      batchIndex: 0,
      rows: [[i64("1")]],
    };
    useQueriesStore.setState((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId
          ? { ...tab, columns, batches: [batch], rowCount: 1, stats: null, resultView: "results" }
          : tab,
      ),
    }));

    useQueriesStore.getState().setExplainAnalyze(tabId, false);
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.explainAnalyze).toBe(false);

    const started = useQueriesStore
      .getState()
      .beginExplain(tabId, "EXPLAIN (FORMAT JSON) SELECT 1");
    expect(started?.request.sql).toBe("EXPLAIN (FORMAT JSON) SELECT 1");

    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.running).toBe(true);
    expect(tab?.runKind).toBe("explain");
    expect(tab?.resultView).toBe("explain");
    expect(tab?.columns).toEqual(columns);
    expect(tab?.batches).toEqual([batch]);
    expect(tab?.explain).toBeNull();

    // Normal query events must not leak into an explain run.
    useQueriesStore.getState().applyEvent(tabId, {
      type: "started",
      queryId: started!.queryId,
      columns: [],
    });
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.columns).toEqual(columns);

    const plan: ExplainPlan = {
      driver: "postgres",
      analyzed: false,
      sourceSql: "SELECT 1",
      explainSql: "EXPLAIN (FORMAT JSON) SELECT 1",
      roots: [],
      rawText: "[]",
      parsed: false,
      parseError: "empty",
      planningTimeMs: null,
      executionTimeMs: null,
      durationMs: 1,
      canceled: false,
    };
    useQueriesStore.getState().completeExplain(tabId, started!.queryId, plan);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.running).toBe(false);
    expect(tab?.runKind).toBeNull();
    expect(tab?.explain).toEqual(plan);
    expect(tab?.resultView).toBe("explain");

    useQueriesStore.getState().setResultView(tabId, "results");
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.resultView).toBe("results");
    expect(tab?.columns).toEqual(columns);

    const nextQuery = useQueriesStore.getState().beginQuery(tabId, "SELECT 2");
    expect(nextQuery).not.toBeNull();
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.explain).toBeNull();
    expect(tab?.resultView).toBe("results");
    expect(tab?.runKind).toBe("query");
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import type { CellValue, ColumnMeta, QueryBatch } from "../bindings";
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

describe("staged insert and delete rows in the queries store", () => {
  const columns: ColumnMeta[] = [
    { name: "id", typeName: "int8", typeOid: null, nullable: false, primaryKey: true },
    { name: "email", typeName: "text", typeOid: null, nullable: true, primaryKey: false },
    { name: "name", typeName: "text", typeOid: null, nullable: true, primaryKey: false },
  ];

  function seedTab(): string {
    const tabId = useQueriesStore.getState().createTab("conn-1");
    const batch: QueryBatch = {
      queryId: "q1",
      batchIndex: 0,
      rows: [
        [i64("1"), text("old@example.com"), text("Old")],
        [i64("2"), text("two@example.com"), text("Two")],
      ],
    };
    useQueriesStore.setState((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId
          ? { ...tab, columns, batches: [batch], rowCount: 2 }
          : tab,
      ),
    }));
    return tabId;
  }

  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("adds drafts, edits or resets cells to DEFAULT, duplicates non-PK values, and removes drafts", () => {
    const tabId = seedTab();
    const store = useQueriesStore.getState();

    const draftId = store.addStagedRow(tabId);
    expect(draftId).not.toBeNull();
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts).toHaveLength(1);
    expect(tab?.stagedInserts[0].id).toBe(draftId);
    expect(tab?.stagedInserts[0].values).toEqual([null, null, null]);

    store.setStagedRowCell(tabId, draftId!, 1, text("new@example.com"));
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts[0].values).toEqual([
      null,
      text("new@example.com"),
      null,
    ]);

    // Explicit SQL NULL is distinct from DEFAULT (null sentinel).
    store.setStagedRowCell(tabId, draftId!, 1, { type: "null" });
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts[0].values[1]).toEqual({ type: "null" });

    store.setStagedRowCell(tabId, draftId!, 1, null);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts[0].values[1]).toBeNull();

    // Duplicate prefills non-PK columns from the effective row and leaves PKs DEFAULT.
    store.stageEdit(tabId, 0, 2, text("Old"), text("Edited Old"));
    const duplicateId = useQueriesStore
      .getState()
      .duplicateStagedRow(tabId, 0, [0]);
    expect(duplicateId).not.toBeNull();
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts).toHaveLength(2);
    const duplicate = tab?.stagedInserts.find((row) => row.id === duplicateId);
    expect(duplicate?.values).toEqual([
      null,
      text("old@example.com"),
      text("Edited Old"),
    ]);

    store.removeStagedRow(tabId, draftId!);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts.map((row) => row.id)).toEqual([duplicateId]);
  });

  it("stages deletes, clears row edits, supports undo, and discards or commits everything", () => {
    const tabId = seedTab();
    let store = useQueriesStore.getState();

    store.stageEdit(tabId, 0, 1, text("old@example.com"), text("edited@example.com"));
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(Object.keys(tab?.edits ?? {})).toHaveLength(1);

    store.stageDeleteRow(tabId, 0);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedDeletes).toEqual([0]);
    expect(tab?.edits).toEqual({});

    // Edits on a row staged for deletion are ignored.
    store.stageEdit(tabId, 0, 1, text("old@example.com"), text("ignored"));
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits).toEqual({});

    store.undoDeleteRow(tabId, 0);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedDeletes).toEqual([]);

    store.stageDeleteRow(tabId, 1);
    const draftId = store.addStagedRow(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts).toHaveLength(1);

    store.removeStagedRow(tabId, draftId!);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.stagedInserts).toHaveLength(0);
    expect(tab?.stagedDeletes).toEqual([1]);

    store.stageEdit(tabId, 0, 1, text("old@example.com"), text("edited"));
    store.discardEdits(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits).toEqual({});
    expect(tab?.stagedInserts).toEqual([]);
    expect(tab?.stagedDeletes).toEqual([]);

    store = useQueriesStore.getState();
    store.addStagedRow(tabId);
    store.stageDeleteRow(tabId, 0);
    store.applyCommittedEdits(tabId);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.edits).toEqual({});
    expect(tab?.stagedInserts).toEqual([]);
    expect(tab?.stagedDeletes).toEqual([]);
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

describe("per-tab quick-filter state in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("preserves applied filters and history per tab and clears only the target tab", () => {
    const first = useQueriesStore.getState().createTab("conn-1", "SELECT * FROM a");
    const second = useQueriesStore.getState().createTab("conn-1", "SELECT * FROM b");
    const store = useQueriesStore.getState();

    store.setQuickFilter(first, {
      filter: "status = 'active'",
      baseSql: "SELECT * FROM a",
      sql: "SELECT * FROM a\nWHERE status = 'active'",
      addToHistory: true,
    });
    store.setQuickFilter(second, {
      filter: "id > 10",
      baseSql: "SELECT * FROM b",
      sql: "SELECT * FROM b\nWHERE id > 10",
      addToHistory: true,
    });
    store.setQuickFilter(first, {
      filter: "total > 100",
      baseSql: "SELECT * FROM a",
      sql: "SELECT * FROM a\nWHERE total > 100",
      addToHistory: true,
    });

    let tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.quickFilter).toBe("total > 100");
    expect(tabs.find((tab) => tab.id === first)?.quickFilterBaseSql).toBe(
      "SELECT * FROM a",
    );
    expect(tabs.find((tab) => tab.id === first)?.quickFilterHistory).toEqual([
      "total > 100",
      "status = 'active'",
    ]);
    expect(tabs.find((tab) => tab.id === second)?.quickFilter).toBe("id > 10");

    useQueriesStore.getState().clearQuickFilter(first);
    tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.quickFilter).toBe("");
    expect(tabs.find((tab) => tab.id === first)?.quickFilterBaseSql).toBeNull();
    expect(tabs.find((tab) => tab.id === first)?.quickFilterHistory).toHaveLength(2);
    expect(tabs.find((tab) => tab.id === second)?.quickFilter).toBe("id > 10");
  });
});

describe("column profiling toggle and local filters in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("toggles inline profile bars per tab and manages local filters until a new query", () => {
    const first = useQueriesStore.getState().createTab("conn-1");
    const second = useQueriesStore.getState().createTab("conn-1");
    let tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.profileBars).toBe(false);

    useQueriesStore.getState().setProfileBars(first, true);
    tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.profileBars).toBe(true);
    expect(tabs.find((tab) => tab.id === second)?.profileBars).toBe(false);

    useQueriesStore.getState().setLocalFilter(first, {
      columnIndex: 0,
      columnName: "status",
      value: text("failed"),
    });
    useQueriesStore.getState().setLocalFilter(first, {
      columnIndex: 1,
      columnName: "region",
      value: { type: "null" },
    });
    // Replacing a filter on the same column keeps one chip for that column.
    useQueriesStore.getState().setLocalFilter(first, {
      columnIndex: 0,
      columnName: "status",
      value: text("active"),
    });
    tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.localFilters).toEqual([
      { columnIndex: 0, columnName: "status", value: text("active") },
      { columnIndex: 1, columnName: "region", value: { type: "null" } },
    ]);

    useQueriesStore.getState().removeLocalFilter(first, 0);
    tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.localFilters).toHaveLength(1);

    const started = useQueriesStore.getState().beginQuery(first, "SELECT 1");
    expect(started).not.toBeNull();
    tabs = useQueriesStore.getState().tabs;
    expect(tabs.find((tab) => tab.id === first)?.localFilters).toEqual([]);
    // The per-tab opt-in toggle stays on across runs in the same tab.
    expect(tabs.find((tab) => tab.id === first)?.profileBars).toBe(true);
  });
});

describe("virtual columns in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("appends virtual columns per tab, deduplicates paths, removes, and clears on new query", () => {
    const tabId = useQueriesStore.getState().createTab("conn-1");
    const store = useQueriesStore.getState();

    const firstId = store.addVirtualColumn(tabId, {
      sourceColumnIndex: 0,
      sourceColumnName: "payload",
      path: ["customer", "tier"],
    });
    expect(firstId).not.toBeNull();
    const duplicateId = useQueriesStore.getState().addVirtualColumn(tabId, {
      sourceColumnIndex: 0,
      sourceColumnName: "payload",
      path: ["customer", "tier"],
    });
    expect(duplicateId).toBe(firstId);

    useQueriesStore.getState().addVirtualColumn(tabId, {
      sourceColumnIndex: 0,
      sourceColumnName: "payload",
      path: ["items", 0, "sku"],
    });
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.virtualColumns).toHaveLength(2);
    expect(tab?.virtualColumns[0].name).toBe("payload.customer.tier");
    expect(tab?.virtualColumns[1].name).toBe("payload.items[0].sku");

    useQueriesStore.getState().removeVirtualColumn(tabId, firstId!);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.virtualColumns).toHaveLength(1);
    expect(tab?.virtualColumns[0].path).toEqual(["items", 0, "sku"]);

    const started = useQueriesStore.getState().beginQuery(tabId, "SELECT 1");
    expect(started).not.toBeNull();
    tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    expect(tab?.virtualColumns).toEqual([]);
  });
});

describe("parameter prompt and per-tab values in the queries store", () => {
  beforeEach(() => {
    useQueriesStore.setState({ tabs: [], activeTabId: null });
  });

  it("stores prompts, merges last-used inputs per tab, and clears on run", () => {
    const first = useQueriesStore.getState().createTab("conn-1", "SELECT :id");
    const second = useQueriesStore.getState().createTab("conn-1", "SELECT :id");

    useQueriesStore.getState().openParameterPrompt(first, {
      sql: "SELECT :id",
      placeholders: [{ kind: "named", name: "id", token: ":id" }],
      preserveQuickFilter: false,
    });
    let tab = useQueriesStore.getState().tabs.find((item) => item.id === first);
    expect(tab?.parameterPrompt?.placeholders[0].token).toBe(":id");

    useQueriesStore.getState().setTabParameterValues(first, {
      ":id": { type: "integer", value: "42" },
    });
    useQueriesStore.getState().setTabParameterValues(first, {
      $1: { type: "text", value: "second" },
    });
    tab = useQueriesStore.getState().tabs.find((item) => item.id === first);
    expect(tab?.parameterValues).toEqual({
      ":id": { type: "integer", value: "42" },
      $1: { type: "text", value: "second" },
    });
    expect(
      useQueriesStore.getState().tabs.find((item) => item.id === second)
        ?.parameterValues,
    ).toEqual({});

    useQueriesStore.getState().closeParameterPrompt(first);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === first);
    expect(tab?.parameterPrompt).toBeNull();
    // Closing the prompt preserves last-used values.
    expect(tab?.parameterValues[":id"]).toEqual({
      type: "integer",
      value: "42",
    });

    useQueriesStore.getState().openParameterPrompt(first, {
      sql: "SELECT :id",
      placeholders: [{ kind: "named", name: "id", token: ":id" }],
      preserveQuickFilter: false,
    });
    const started = useQueriesStore.getState().beginQuery(first, "SELECT :id", [
      { name: ":id", value: { type: "i64", value: "42" } },
    ]);
    expect(started?.request.params).toEqual([
      { name: ":id", value: { type: "i64", value: "42" } },
    ]);
    tab = useQueriesStore.getState().tabs.find((item) => item.id === first);
    expect(tab?.parameterPrompt).toBeNull();
  });
});

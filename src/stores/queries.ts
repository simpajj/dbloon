import { create } from "zustand";
import type {
  AppError,
  CellValue,
  ConnectionId,
  ExportFormat,
  QueryEvent,
  QueryExportResult,
  QueryParam,
  QueryRequest,
  WorkspaceTab,
} from "../bindings";
import type {
  ParameterPromptState,
  QueryTab,
  ResultView,
  StagedInsertRow,
  VirtualColumn,
} from "../types/ui";
import type { ParameterInput } from "../utils/params";
import type { ExplainPlan } from "../utils/explain";
import { filterValuesEqual, type LocalFilter } from "../utils/columnProfile";
import { formatJsonPathLabel, type JsonPathSegment } from "../utils/jsonPath";
import { generateUuidV4 } from "../utils/uuid";
import {
  applyEditsToBatches,
  buildDuplicateRowValues,
  cellValuesEqual,
  editKey,
  hasStagedChanges,
  revertEditInMap,
  revertRowInMap,
  stageEditInMap,
} from "../utils/edits";

let tabSequence = 0;
let titleSequence = 0;

type CreateTabOptions = {
  databaseName?: string | null;
  customTitle?: string | null;
  workbookId?: string | null;
  workbookQueryId?: string | null;
  workbookSavedSql?: string | null;
};

function createTabData(
  connectionId: ConnectionId | null,
  sql = "",
  options: CreateTabOptions = {},
): QueryTab {
  tabSequence += 1;
  titleSequence += 1;
  return {
    id: `tab-${generateUuidV4()}`,
    title: `Query ${titleSequence}`,
    customTitle: options.customTitle ?? null,
    connectionId,
    databaseName: options.databaseName ?? null,
    workbookId: options.workbookId ?? null,
    workbookQueryId: options.workbookQueryId ?? null,
    workbookSavedSql: options.workbookSavedSql ?? null,
    cursorOffset: null,
    sql,
    queryId: null,
    running: false,
    canceling: false,
    columns: [],
    virtualColumns: [],
    batches: [],
    rowCount: 0,
    stats: null,
    error: null,
    lastExecutedSql: null,
    quickFilter: "",
    quickFilterBaseSql: null,
    quickFilterHistory: [],
    profileBars: false,
    localFilters: [],
    edits: {},
    stagedInserts: [],
    stagedDeletes: [],
    reviewOpen: false,
    explain: null,
    resultView: "results",
    runKind: null,
    explainAnalyze: true,
    parameterValues: {},
    parameterPrompt: null,
    exportState: null,
  };
}

function tabFromWorkspace(saved: WorkspaceTab): QueryTab {
  return {
    id: saved.id,
    title: saved.title || "Query",
    customTitle: saved.customTitle,
    connectionId: saved.connectionId,
    databaseName: saved.databaseName,
    workbookId: saved.workbookId,
    workbookQueryId: saved.workbookQueryId,
    workbookSavedSql:
      saved.workbookId && saved.workbookQueryId ? saved.sql : null,
    cursorOffset: saved.cursorOffset,
    sql: saved.sql,
    queryId: null,
    running: false,
    canceling: false,
    columns: [],
    virtualColumns: [],
    batches: [],
    rowCount: 0,
    stats: null,
    error: null,
    lastExecutedSql: null,
    quickFilter: "",
    quickFilterBaseSql: null,
    quickFilterHistory: [],
    profileBars: false,
    localFilters: [],
    edits: {},
    stagedInserts: [],
    stagedDeletes: [],
    reviewOpen: false,
    explain: null,
    resultView: "results",
    runKind: null,
    explainAnalyze: true,
    parameterValues: {},
    parameterPrompt: null,
    exportState: null,
  };
}

export type QueryExecutionStart = {
  queryId: string;
  request: QueryRequest;
};

export type AddVirtualColumnInput = {
  sourceColumnIndex: number;
  sourceColumnName: string;
  path: JsonPathSegment[];
  name?: string;
};

export type QueriesState = {
  tabs: QueryTab[];
  activeTabId: string | null;

  createTab: (
    connectionId: ConnectionId | null,
    sql?: string,
    options?: CreateTabOptions,
  ) => string;
  closeTab: (tabId: string) => string | null;
  setActiveTab: (tabId: string) => void;
  moveTab: (tabId: string, targetIndex: number) => void;
  restoreTabs: (saved: WorkspaceTab[]) => void;
  updateSql: (tabId: string, sql: string) => void;
  setCursorOffset: (tabId: string, cursorOffset: number | null) => void;
  setTabCustomTitle: (tabId: string, customTitle: string | null) => void;
  setTabConnection: (
    tabId: string,
    connectionId: ConnectionId | null,
    databaseName?: string | null,
  ) => void;
  setTabDatabase: (tabId: string, databaseName: string | null) => void;
  linkTabToWorkbook: (
    tabId: string,
    link: {
      workbookId: string;
      workbookQueryId: string;
      savedSql: string;
      customTitle?: string | null;
    },
  ) => void;
  markWorkbookSaved: (tabId: string, workbookQueryId: string, savedSql: string) => void;
  syncConnection: (connectionId: ConnectionId | null) => void;
  clearTabError: (tabId: string) => void;
  setTabError: (tabId: string, error: AppError) => void;
  setQuickFilter: (
    tabId: string,
    update: {
      filter: string;
      baseSql: string | null;
      sql?: string;
      addToHistory?: boolean;
    },
  ) => void;
  clearQuickFilter: (tabId: string) => void;
  setProfileBars: (tabId: string, enabled: boolean) => void;
  setLocalFilter: (tabId: string, filter: LocalFilter) => void;
  removeLocalFilter: (tabId: string, columnIndex: number) => void;
  clearLocalFilters: (tabId: string) => void;
  addVirtualColumn: (tabId: string, input: AddVirtualColumnInput) => string | null;
  removeVirtualColumn: (tabId: string, virtualColumnId: string) => void;

  openParameterPrompt: (tabId: string, prompt: ParameterPromptState) => void;
  closeParameterPrompt: (tabId: string) => void;
  setTabParameterValues: (
    tabId: string,
    values: Record<string, ParameterInput>,
  ) => void;
  beginQuery: (
    tabId: string,
    sql: string,
    params?: QueryParam[] | null,
  ) => QueryExecutionStart | null;
  beginExplain: (tabId: string, explainSql: string) => QueryExecutionStart | null;
  completeExplain: (tabId: string, queryId: string, plan: ExplainPlan) => void;
  applyEvent: (tabId: string, event: QueryEvent) => void;
  failQueryStart: (tabId: string, queryId: string, error: AppError) => void;
  setCanceling: (tabId: string, canceling: boolean) => void;
  setResultView: (tabId: string, view: ResultView) => void;
  setExplainAnalyze: (tabId: string, analyze: boolean) => void;

  stageEdit: (
    tabId: string,
    rowIndex: number,
    columnIndex: number,
    original: CellValue,
    value: CellValue,
  ) => void;
  revertEdit: (tabId: string, rowIndex: number, columnIndex: number) => void;
  revertRowEdits: (tabId: string, rowIndex: number) => void;
  addStagedRow: (tabId: string) => string | null;
  duplicateStagedRow: (
    tabId: string,
    rowIndex: number,
    pkResultIndices: Iterable<number>,
  ) => string | null;
  setStagedRowCell: (
    tabId: string,
    draftId: string,
    columnIndex: number,
    value: CellValue | null,
  ) => void;
  removeStagedRow: (tabId: string, draftId: string) => void;
  stageDeleteRow: (tabId: string, rowIndex: number) => void;
  undoDeleteRow: (tabId: string, rowIndex: number) => void;
  discardEdits: (tabId: string) => void;
  setReviewOpen: (tabId: string, open: boolean) => void;
  applyCommittedEdits: (tabId: string) => void;

  beginExport: (
    tabId: string,
    job: { queryId: string; format: ExportFormat; destinationPath: string },
  ) => void;
  setExportCanceling: (tabId: string, canceling: boolean) => void;
  completeExport: (tabId: string, queryId: string, result: QueryExportResult) => void;
  failExport: (tabId: string, queryId: string, error: AppError) => void;
  reportExportError: (tabId: string, format: ExportFormat, error: AppError) => void;
  dismissExport: (tabId: string) => void;
};

function mapTab(tabs: QueryTab[], tabId: string, updater: (tab: QueryTab) => QueryTab): QueryTab[] {
  let changed = false;
  const next = tabs.map((tab) => {
    if (tab.id !== tabId) return tab;
    const updated = updater(tab);
    if (updated !== tab) changed = true;
    return updated;
  });
  return changed ? next : tabs;
}

export const useQueriesStore = create<QueriesState>((set, get) => ({
  tabs: [],
  activeTabId: null,

  createTab: (connectionId, sql = "", options = {}) => {
    const tab = createTabData(connectionId, sql, options);
    set((state) => ({
      tabs: [...state.tabs, tab],
      activeTabId: tab.id,
    }));
    return tab.id;
  },

  closeTab: (tabId) => {
    const state = get();
    const index = state.tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) return state.activeTabId;
    const remaining = state.tabs.filter((tab) => tab.id !== tabId);
    if (remaining.length === 0) {
      set({ tabs: [], activeTabId: null });
      return null;
    }
    let activeTabId = state.activeTabId;
    if (
      activeTabId === tabId ||
      !remaining.some((tab) => tab.id === activeTabId)
    ) {
      const neighbor = remaining[Math.min(index, remaining.length - 1)];
      activeTabId = neighbor.id;
    }
    set({ tabs: remaining, activeTabId });
    return activeTabId;
  },

  setActiveTab: (tabId) => {
    if (!get().tabs.some((tab) => tab.id === tabId)) return;
    set({ activeTabId: tabId });
  },

  moveTab: (tabId, targetIndex) => {
    set((state) => {
      const index = state.tabs.findIndex((tab) => tab.id === tabId);
      if (index === -1) return {};
      const bounded = Math.max(0, Math.min(targetIndex, state.tabs.length - 1));
      if (bounded === index) return {};
      const tabs = [...state.tabs];
      const [moved] = tabs.splice(index, 1);
      tabs.splice(bounded, 0, moved);
      return { tabs };
    });
  },

  restoreTabs: (saved) => {
    if (saved.length === 0) {
      titleSequence = 0;
      set({ tabs: [], activeTabId: null });
      return;
    }
    let maxTitleSequence = 0;
    for (const item of saved) {
      const match = /^Query (\d+)$/.exec(item.title);
      if (match) {
        maxTitleSequence = Math.max(maxTitleSequence, Number(match[1]));
      }
    }
    titleSequence = maxTitleSequence;
    const tabs = saved.map(tabFromWorkspace);
    const active = saved.find((item) => item.isActive);
    const activeTabId =
      (active && tabs.find((item) => item.id === active.id)?.id) ?? tabs[0].id;
    set({ tabs, activeTabId });
  },

  updateSql: (tabId, sql) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => (tab.sql === sql ? tab : { ...tab, sql })),
    }));
  },

  setCursorOffset: (tabId, cursorOffset) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.cursorOffset === cursorOffset ? tab : { ...tab, cursorOffset },
      ),
    }));
  },

  setTabCustomTitle: (tabId, customTitle) => {
    const trimmed = customTitle?.trim();
    const nextTitle = trimmed ? trimmed : null;
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.customTitle === nextTitle ? tab : { ...tab, customTitle: nextTitle },
      ),
    }));
  },

  setTabConnection: (tabId, connectionId, databaseName) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (tab.connectionId === connectionId) {
          if (databaseName === undefined || tab.databaseName === databaseName) return tab;
          return { ...tab, databaseName };
        }
        return {
          ...tab,
          connectionId,
          databaseName: databaseName === undefined ? null : databaseName,
        };
      }),
    }));
  },

  setTabDatabase: (tabId, databaseName) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.databaseName === databaseName ? tab : { ...tab, databaseName },
      ),
    }));
  },

  linkTabToWorkbook: (tabId, link) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => ({
        ...tab,
        workbookId: link.workbookId,
        workbookQueryId: link.workbookQueryId,
        workbookSavedSql: link.savedSql,
        customTitle:
          link.customTitle === undefined ? tab.customTitle : link.customTitle,
      })),
    }));
  },

  markWorkbookSaved: (tabId, workbookQueryId, savedSql) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (
          tab.workbookQueryId === workbookQueryId &&
          tab.workbookSavedSql === savedSql
        ) {
          return tab;
        }
        return {
          ...tab,
          workbookId: tab.workbookId,
          workbookQueryId,
          workbookSavedSql: savedSql,
        };
      }),
    }));
  },

  syncConnection: (connectionId) => {
    if (!connectionId) return;
    set((state) => {
      let changed = false;
      const tabs = state.tabs.map((tab) => {
        if (tab.running || tab.connectionId !== null) return tab;
        changed = true;
        return { ...tab, connectionId };
      });
      return changed ? { tabs } : {};
    });
  },

  clearTabError: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.error === null ? tab : { ...tab, error: null },
      ),
    }));
  },

  setTabError: (tabId, error) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => ({
        ...tab,
        error,
        running: false,
        canceling: false,
      })),
    }));
  },

  setQuickFilter: (tabId, update) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const filter = update.filter;
        const history =
          update.addToHistory && filter.trim()
            ? [
                filter,
                ...tab.quickFilterHistory.filter((entry) => entry !== filter),
              ].slice(0, 8)
            : tab.quickFilterHistory;
        if (
          tab.quickFilter === filter &&
          tab.quickFilterBaseSql === update.baseSql &&
          tab.quickFilterHistory === history &&
          (update.sql === undefined || tab.sql === update.sql)
        ) {
          return tab;
        }
        return {
          ...tab,
          quickFilter: filter,
          quickFilterBaseSql: update.baseSql,
          quickFilterHistory: history,
          sql: update.sql === undefined ? tab.sql : update.sql,
        };
      }),
    }));
  },

  clearQuickFilter: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.quickFilter === "" && tab.quickFilterBaseSql === null
          ? tab
          : { ...tab, quickFilter: "", quickFilterBaseSql: null },
      ),
    }));
  },

  setProfileBars: (tabId, enabled) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.profileBars === enabled ? tab : { ...tab, profileBars: enabled },
      ),
    }));
  },

  setLocalFilter: (tabId, filter) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const existing = tab.localFilters.findIndex(
          (item) => item.columnIndex === filter.columnIndex,
        );
        const next = tab.localFilters.slice();
        if (existing === -1) {
          next.push(filter);
        } else {
          const current = next[existing];
          if (
            current.columnName === filter.columnName &&
            filterValuesEqual(current.value, filter.value)
          ) {
            return tab;
          }
          next[existing] = filter;
        }
        return { ...tab, localFilters: next };
      }),
    }));
  },

  removeLocalFilter: (tabId, columnIndex) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const localFilters = tab.localFilters.filter(
          (filter) => filter.columnIndex !== columnIndex,
        );
        return localFilters.length === tab.localFilters.length
          ? tab
          : { ...tab, localFilters };
      }),
    }));
  },

  clearLocalFilters: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.localFilters.length === 0 ? tab : { ...tab, localFilters: [] },
      ),
    }));
  },

  addVirtualColumn: (tabId, input) => {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab) return null;
    if (!Number.isInteger(input.sourceColumnIndex) || input.sourceColumnIndex < 0) {
      return null;
    }
    const sourceColumnName = input.sourceColumnName.trim();
    if (!sourceColumnName) return null;
    const path = [...input.path];
    const existing = tab.virtualColumns.find(
      (column) =>
        column.sourceColumnIndex === input.sourceColumnIndex &&
        column.path.length === path.length &&
        column.path.every((segment, index) => segment === path[index]),
    );
    if (existing) return existing.id;
    const pathLabel = formatJsonPathLabel(path);
    const fallbackName = pathLabel
      ? `${sourceColumnName}.${pathLabel}`
      : sourceColumnName;
    const named = input.name?.trim();
    const column: VirtualColumn = {
      id: `vc-${generateUuidV4()}`,
      sourceColumnIndex: input.sourceColumnIndex,
      sourceColumnName,
      path,
      name: named ? named : fallbackName,
    };
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (item) => ({
        ...item,
        virtualColumns: [...item.virtualColumns, column],
      })),
    }));
    return column.id;
  },

  removeVirtualColumn: (tabId, virtualColumnId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const virtualColumns = tab.virtualColumns.filter(
          (column) => column.id !== virtualColumnId,
        );
        return virtualColumns.length === tab.virtualColumns.length
          ? tab
          : { ...tab, virtualColumns };
      }),
    }));
  },

  openParameterPrompt: (tabId, prompt) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.parameterPrompt === prompt ? tab : { ...tab, parameterPrompt: prompt },
      ),
    }));
  },

  closeParameterPrompt: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.parameterPrompt === null ? tab : { ...tab, parameterPrompt: null },
      ),
    }));
  },

  setTabParameterValues: (tabId, values) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => ({
        ...tab,
        parameterValues: { ...tab.parameterValues, ...values },
      })),
    }));
  },

  beginQuery: (tabId, sql, params = null) => {
    const state = get();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (!tab || tab.running || tab.connectionId === null) return null;
    const queryId = generateUuidV4();
    const request: QueryRequest = {
      queryId,
      connectionId: tab.connectionId,
      databaseName: tab.databaseName,
      sql,
      rowCap: null,
      params: params ?? null,
    };
    set((current) => ({
      tabs: mapTab(current.tabs, tabId, (item) => ({
        ...item,
        queryId,
        running: true,
        canceling: false,
        runKind: "query",
        columns: [],
        virtualColumns: [],
        batches: [],
        rowCount: 0,
        stats: null,
        error: null,
        lastExecutedSql: sql,
        localFilters: [],
        edits: {},
        stagedInserts: [],
        stagedDeletes: [],
        reviewOpen: false,
        explain: null,
        resultView: "results",
        parameterPrompt: null,
        exportState: null,
      })),
    }));
    return { queryId, request };
  },

  beginExplain: (tabId, explainSql) => {
    const state = get();
    const tab = state.tabs.find((item) => item.id === tabId);
    if (!tab || tab.running || tab.connectionId === null) return null;
    const queryId = generateUuidV4();
    const request: QueryRequest = {
      queryId,
      connectionId: tab.connectionId,
      databaseName: tab.databaseName,
      sql: explainSql,
      rowCap: null,
      params: null,
    };
    set((current) => ({
      tabs: mapTab(current.tabs, tabId, (item) => ({
        ...item,
        queryId,
        running: true,
        canceling: false,
        runKind: "explain",
        error: null,
        explain: null,
        resultView: "explain",
      })),
    }));
    return { queryId, request };
  },

  completeExplain: (tabId, queryId, plan) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (tab.queryId !== queryId || tab.runKind !== "explain") return tab;
        return {
          ...tab,
          running: false,
          canceling: false,
          runKind: null,
          explain: plan,
          error: null,
        };
      }),
    }));
  },

  applyEvent: (tabId, event) => {
    const eventQueryId =
      event.type === "batch" ? event.batch.queryId : event.queryId;
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (!tab.running || tab.queryId !== eventQueryId || tab.runKind !== "query") return tab;
        switch (event.type) {
          case "started":
            return { ...tab, columns: event.columns, virtualColumns: [] };
          case "batch":
            return {
              ...tab,
              batches: [...tab.batches, event.batch],
              rowCount: tab.rowCount + event.batch.rows.length,
            };
          case "finished":
            return {
              ...tab,
              running: false,
              canceling: false,
              runKind: null,
              stats: event.stats,
              rowCount: event.stats.rowsReturned,
            };
          case "failed":
            return {
              ...tab,
              running: false,
              canceling: false,
              runKind: null,
              error: event.error,
            };
        }
      }),
    }));
  },

  failQueryStart: (tabId, queryId, error) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (tab.queryId !== queryId) return tab;
        return { ...tab, running: false, canceling: false, runKind: null, error };
      }),
    }));
  },

  setCanceling: (tabId, canceling) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.canceling === canceling ? tab : { ...tab, canceling },
      ),
    }));
  },

  setResultView: (tabId, view) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.resultView === view ? tab : { ...tab, resultView: view },
      ),
    }));
  },

  setExplainAnalyze: (tabId, analyze) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.explainAnalyze === analyze ? tab : { ...tab, explainAnalyze: analyze },
      ),
    }));
  },

  stageEdit: (tabId, rowIndex, columnIndex, original, value) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (tab.stagedDeletes.includes(rowIndex)) return tab;
        const edits = stageEditInMap(tab.edits, rowIndex, columnIndex, original, value);
        if (edits === tab.edits) return tab;
        const next = { ...tab, edits };
        return {
          ...next,
          reviewOpen: hasStagedChanges(next) ? tab.reviewOpen : false,
        };
      }),
    }));
  },

  revertEdit: (tabId, rowIndex, columnIndex) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const edits = revertEditInMap(tab.edits, rowIndex, columnIndex);
        if (edits === tab.edits) return tab;
        const next = { ...tab, edits };
        return {
          ...next,
          reviewOpen: hasStagedChanges(next) ? tab.reviewOpen : false,
        };
      }),
    }));
  },

  revertRowEdits: (tabId, rowIndex) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const edits = revertRowInMap(tab.edits, rowIndex);
        if (edits === tab.edits) return tab;
        const next = { ...tab, edits };
        return {
          ...next,
          reviewOpen: hasStagedChanges(next) ? tab.reviewOpen : false,
        };
      }),
    }));
  },

  addStagedRow: (tabId) => {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab) return null;
    const id = `draft-${generateUuidV4()}`;
    const draft: StagedInsertRow = {
      id,
      values: new Array<CellValue | null>(tab.columns.length).fill(null),
    };
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (item) => ({
        ...item,
        stagedInserts: [...item.stagedInserts, draft],
      })),
    }));
    return id;
  },

  duplicateStagedRow: (tabId, rowIndex, pkResultIndices) => {
    const tab = get().tabs.find((item) => item.id === tabId);
    if (!tab) return null;
    if (!Number.isInteger(rowIndex) || rowIndex < 0) return null;
    if (tab.stagedDeletes.includes(rowIndex)) return null;
    const flatRows = tab.batches.flatMap((batch) => batch.rows);
    const sourceRow = flatRows[rowIndex];
    if (!sourceRow) return null;
    const columnCount = tab.columns.length || sourceRow.length;
    const effectiveRow: CellValue[] = [];
    for (let columnIndex = 0; columnIndex < columnCount; columnIndex += 1) {
      const edit = tab.edits[editKey(rowIndex, columnIndex)];
      effectiveRow.push(edit ? edit.value : sourceRow[columnIndex] ?? { type: "null" });
    }
    const id = `draft-${generateUuidV4()}`;
    const draft: StagedInsertRow = {
      id,
      values: buildDuplicateRowValues(effectiveRow, columnCount, pkResultIndices),
    };
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (item) => ({
        ...item,
        stagedInserts: [...item.stagedInserts, draft],
      })),
    }));
    return id;
  },

  setStagedRowCell: (tabId, draftId, columnIndex, value) => {
    if (!Number.isInteger(columnIndex) || columnIndex < 0) return;
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const draftIndex = tab.stagedInserts.findIndex((draft) => draft.id === draftId);
        if (draftIndex === -1) return tab;
        const draft = tab.stagedInserts[draftIndex];
        if (columnIndex >= tab.columns.length) return tab;
        const existing = draft.values[columnIndex] ?? null;
        if (existing === value) return tab;
        if (existing !== null && value !== null && cellValuesEqual(existing, value)) return tab;
        const values = draft.values.slice();
        while (values.length < tab.columns.length) values.push(null);
        values[columnIndex] = value;
        const stagedInserts = tab.stagedInserts.slice();
        stagedInserts[draftIndex] = { ...draft, values };
        return { ...tab, stagedInserts };
      }),
    }));
  },

  removeStagedRow: (tabId, draftId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        const stagedInserts = tab.stagedInserts.filter((draft) => draft.id !== draftId);
        if (stagedInserts.length === tab.stagedInserts.length) return tab;
        const next = { ...tab, stagedInserts };
        return {
          ...next,
          reviewOpen: hasStagedChanges(next) ? tab.reviewOpen : false,
        };
      }),
    }));
  },

  stageDeleteRow: (tabId, rowIndex) => {
    if (!Number.isInteger(rowIndex) || rowIndex < 0) return;
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (tab.stagedDeletes.includes(rowIndex)) return tab;
        return {
          ...tab,
          edits: revertRowInMap(tab.edits, rowIndex),
          stagedDeletes: [...tab.stagedDeletes, rowIndex].sort((left, right) => left - right),
        };
      }),
    }));
  },

  undoDeleteRow: (tabId, rowIndex) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (!tab.stagedDeletes.includes(rowIndex)) return tab;
        const next = {
          ...tab,
          stagedDeletes: tab.stagedDeletes.filter((index) => index !== rowIndex),
        };
        return {
          ...next,
          reviewOpen: hasStagedChanges(next) ? tab.reviewOpen : false,
        };
      }),
    }));
  },

  discardEdits: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        !hasStagedChanges(tab) && !tab.reviewOpen
          ? tab
          : { ...tab, edits: {}, stagedInserts: [], stagedDeletes: [], reviewOpen: false },
      ),
    }));
  },

  setReviewOpen: (tabId, open) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.reviewOpen === open ? tab : { ...tab, reviewOpen: open },
      ),
    }));
  },

  applyCommittedEdits: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (!hasStagedChanges(tab) && !tab.reviewOpen) return tab;
        return {
          ...tab,
          batches: applyEditsToBatches(tab.batches, tab.edits),
          edits: {},
          stagedInserts: [],
          stagedDeletes: [],
          reviewOpen: false,
        };
      }),
    }));
  },

  beginExport: (tabId, job) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => ({
        ...tab,
        exportState: {
          ...job,
          running: true,
          canceling: false,
          error: null,
          result: null,
        },
      })),
    }));
  },

  setExportCanceling: (tabId, canceling) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.exportState === null || tab.exportState.canceling === canceling
          ? tab
          : {
              ...tab,
              exportState: { ...tab.exportState, canceling },
            },
      ),
    }));
  },

  completeExport: (tabId, queryId, result) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (!tab.exportState || tab.exportState.queryId !== queryId) return tab;
        return {
          ...tab,
          exportState: {
            ...tab.exportState,
            running: false,
            canceling: false,
            error: null,
            result,
          },
        };
      }),
    }));
  },

  failExport: (tabId, queryId, error) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => {
        if (!tab.exportState || tab.exportState.queryId !== queryId) return tab;
        return {
          ...tab,
          exportState: {
            ...tab.exportState,
            running: false,
            canceling: false,
            error,
            result: null,
          },
        };
      }),
    }));
  },

  reportExportError: (tabId, format, error) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) => ({
        ...tab,
        exportState: {
          queryId: "",
          format,
          destinationPath: "",
          running: false,
          canceling: false,
          error,
          result: null,
        },
      })),
    }));
  },

  dismissExport: (tabId) => {
    set((state) => ({
      tabs: mapTab(state.tabs, tabId, (tab) =>
        tab.exportState === null ? tab : { ...tab, exportState: null },
      ),
    }));
  },
}));

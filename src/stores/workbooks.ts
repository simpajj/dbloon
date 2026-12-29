import { create } from "zustand";
import type { AppError, Workbook, WorkbookQuery } from "../bindings";
import * as api from "../api/workbooks";
import { normalizeAppError } from "../api/invoke";

export type WorkbooksState = {
  workbooks: Workbook[];
  queriesByWorkbook: Record<string, WorkbookQuery[]>;
  loaded: boolean;
  loading: boolean;
  error: AppError | null;

  load: () => Promise<void>;
  createWorkbook: (name: string) => Promise<Workbook>;
  renameWorkbook: (workbookId: string, name: string) => Promise<Workbook>;
  deleteWorkbook: (workbookId: string) => Promise<void>;
  saveQuery: (
    workbookId: string,
    title: string,
    sql: string,
  ) => Promise<WorkbookQuery>;
  updateQuery: (
    queryId: string,
    update: { title?: string; sql?: string },
  ) => Promise<WorkbookQuery>;
  deleteQuery: (workbookId: string, queryId: string) => Promise<void>;
  reorderQueries: (workbookId: string, queryIds: string[]) => Promise<void>;
  getQuery: (workbookId: string, queryId: string) => WorkbookQuery | undefined;
};

export const useWorkbooksStore = create<WorkbooksState>((set, get) => ({
  workbooks: [],
  queriesByWorkbook: {},
  loaded: false,
  loading: false,
  error: null,

  load: async () => {
    if (get().loading) return;
    set({ loading: true, error: null });
    try {
      const workbooks = await api.workbookList();
      const entries = await Promise.all(
        workbooks.map(async (workbook) => {
          const queries = await api.workbookListQueries(workbook.id);
          return [workbook.id, queries] as const;
        }),
      );
      set({
        workbooks,
        queriesByWorkbook: Object.fromEntries(entries),
        loaded: true,
        loading: false,
      });
    } catch (error) {
      set({
        error: normalizeAppError(error),
        loaded: true,
        loading: false,
      });
    }
  },

  createWorkbook: async (name) => {
    try {
      const workbook = await api.workbookCreate(name);
      set((state) => {
        const next = [...state.workbooks, workbook].sort((left, right) =>
          left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
        );
        return {
          workbooks: next,
          queriesByWorkbook: {
            ...state.queriesByWorkbook,
            [workbook.id]: [],
          },
          error: null,
        };
      });
      return workbook;
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  renameWorkbook: async (workbookId, name) => {
    try {
      const updated = await api.workbookRename(workbookId, name);
      set((state) => {
        const workbooks = state.workbooks
          .map((item) => (item.id === workbookId ? updated : item))
          .sort((left, right) =>
            left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
          );
        return { workbooks, error: null };
      });
      return updated;
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  deleteWorkbook: async (workbookId) => {
    try {
      await api.workbookDelete(workbookId);
      set((state) => {
        const queriesByWorkbook = { ...state.queriesByWorkbook };
        delete queriesByWorkbook[workbookId];
        return {
          workbooks: state.workbooks.filter((item) => item.id !== workbookId),
          queriesByWorkbook,
          error: null,
        };
      });
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  saveQuery: async (workbookId, title, sql) => {
    try {
      const query = await api.workbookSaveQuery(workbookId, title, sql);
      set((state) => ({
        queriesByWorkbook: {
          ...state.queriesByWorkbook,
          [workbookId]: [...(state.queriesByWorkbook[workbookId] ?? []), query],
        },
        error: null,
      }));
      return query;
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  updateQuery: async (queryId, update) => {
    try {
      const updated = await api.workbookUpdateQuery(queryId, update);
      set((state) => {
        const current = state.queriesByWorkbook[updated.workbookId] ?? [];
        return {
          queriesByWorkbook: {
            ...state.queriesByWorkbook,
            [updated.workbookId]: current.map((item) =>
              item.id === updated.id ? updated : item,
            ),
          },
          error: null,
        };
      });
      return updated;
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  deleteQuery: async (workbookId, queryId) => {
    try {
      await api.workbookDeleteQuery(queryId);
      set((state) => ({
        queriesByWorkbook: {
          ...state.queriesByWorkbook,
          [workbookId]: (state.queriesByWorkbook[workbookId] ?? []).filter(
            (item) => item.id !== queryId,
          ),
        },
        error: null,
      }));
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  reorderQueries: async (workbookId, queryIds) => {
    try {
      await api.workbookReorderQueries(workbookId, queryIds);
      set((state) => {
        const current = state.queriesByWorkbook[workbookId] ?? [];
        const byId = new Map(current.map((item) => [item.id, item]));
        const reordered = queryIds
          .map((id) => byId.get(id))
          .filter((item): item is WorkbookQuery => item !== undefined)
          .map((item, index) => ({ ...item, sortOrder: index }));
        return {
          queriesByWorkbook: {
            ...state.queriesByWorkbook,
            [workbookId]: reordered,
          },
          error: null,
        };
      });
    } catch (error) {
      const appError = normalizeAppError(error);
      set({ error: appError });
      throw appError;
    }
  },

  getQuery: (workbookId, queryId) => {
    return (get().queriesByWorkbook[workbookId] ?? []).find(
      (item) => item.id === queryId,
    );
  },
}));

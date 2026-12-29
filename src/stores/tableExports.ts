import { create } from "zustand";
import type {
  AppError,
  ConnectionId,
  ExportFormat,
  QueryExportResult,
} from "../bindings";

export type TableExportJobStatus = "running" | "success" | "canceled" | "error";

export type TableExportJob = {
  queryId: string;
  connectionId: ConnectionId;
  tableName: string;
  format: ExportFormat;
  destinationPath: string;
  sql: string;
  status: TableExportJobStatus;
  canceling: boolean;
  startedAt: number;
  finishedAt: number | null;
  result: QueryExportResult | null;
  error: AppError | null;
};

export type BeginTableExportJob = {
  queryId: string;
  connectionId: ConnectionId;
  tableName: string;
  format: ExportFormat;
  destinationPath: string;
  sql: string;
};

export type TableExportsState = {
  jobs: TableExportJob[];
  begin: (job: BeginTableExportJob) => void;
  setCanceling: (queryId: string, canceling: boolean) => void;
  complete: (queryId: string, result: QueryExportResult) => void;
  fail: (queryId: string, error: AppError) => void;
  dismiss: (queryId: string) => void;
};

function mapJob(
  jobs: TableExportJob[],
  queryId: string,
  updater: (job: TableExportJob) => TableExportJob,
): TableExportJob[] {
  let changed = false;
  const next = jobs.map((job) => {
    if (job.queryId !== queryId) return job;
    const updated = updater(job);
    if (updated !== job) changed = true;
    return updated;
  });
  return changed ? next : jobs;
}

export const useTableExportsStore = create<TableExportsState>((set) => ({
  jobs: [],

  begin: (job) => {
    set((state) => ({
      jobs: [
        ...state.jobs.filter((existing) => existing.queryId !== job.queryId),
        {
          ...job,
          status: "running",
          canceling: false,
          startedAt: Date.now(),
          finishedAt: null,
          result: null,
          error: null,
        },
      ],
    }));
  },

  setCanceling: (queryId, canceling) => {
    set((state) => ({
      jobs: mapJob(state.jobs, queryId, (job) =>
        job.canceling === canceling ? job : { ...job, canceling },
      ),
    }));
  },

  complete: (queryId, result) => {
    set((state) => ({
      jobs: mapJob(state.jobs, queryId, (job) => ({
        ...job,
        status: result.canceled ? "canceled" : "success",
        canceling: false,
        finishedAt: Date.now(),
        result,
        error: null,
      })),
    }));
  },

  fail: (queryId, error) => {
    set((state) => ({
      jobs: mapJob(state.jobs, queryId, (job) => ({
        ...job,
        status: "error",
        canceling: false,
        finishedAt: Date.now(),
        result: null,
        error,
      })),
    }));
  },

  dismiss: (queryId) => {
    set((state) => ({
      jobs: state.jobs.filter((job) => job.queryId !== queryId),
    }));
  },
}));

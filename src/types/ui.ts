import type {
  AppError,
  CellValue,
  ColumnMeta,
  ConnectionConfig,
  ConnectionId,
  ExportFormat,
  QueryBatch,
  QueryExportResult,
  QueryStats,
  SchemaNode,
} from "../bindings";
import type { ExplainPlan } from "../utils/explain";

export type ResultView = "results" | "explain";

export type QueryRunKind = "query" | "explain";

export type SchemaTreeChildrenState = "unloaded" | "loading" | "loaded" | "error";

export type SchemaTreeNode = SchemaNode & {
  children?: SchemaTreeNode[];
  childrenState: SchemaTreeChildrenState;
  error: AppError | null;
};

export type StagedEdit = {
  rowIndex: number;
  columnIndex: number;
  original: CellValue;
  value: CellValue;
};

export type ExportJobState = {
  queryId: string;
  format: ExportFormat;
  destinationPath: string;
  running: boolean;
  canceling: boolean;
  error: AppError | null;
  result: QueryExportResult | null;
};

export type QueryTab = {
  id: string;
  title: string;
  customTitle: string | null;
  connectionId: ConnectionId | null;
  databaseName: string | null;
  workbookId: string | null;
  workbookQueryId: string | null;
  workbookSavedSql: string | null;
  cursorOffset: number | null;
  sql: string;
  queryId: string | null;
  running: boolean;
  canceling: boolean;
  columns: ColumnMeta[];
  batches: QueryBatch[];
  rowCount: number;
  stats: QueryStats | null;
  error: AppError | null;
  lastExecutedSql: string | null;
  edits: Record<string, StagedEdit>;
  reviewOpen: boolean;
  explain: ExplainPlan | null;
  resultView: ResultView;
  runKind: QueryRunKind | null;
  explainAnalyze: boolean;
  exportState: ExportJobState | null;
};

export type ConnectionDialogState = {
  mode: "create" | "edit";
  config: ConnectionConfig;
} | null;

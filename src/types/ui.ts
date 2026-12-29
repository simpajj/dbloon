import type {
  AppError,
  ColumnMeta,
  ConnectionConfig,
  ConnectionId,
  QueryBatch,
  QueryStats,
  SchemaNode,
} from "../bindings";

export type SchemaTreeChildrenState = "unloaded" | "loading" | "loaded" | "error";

export type SchemaTreeNode = SchemaNode & {
  children?: SchemaTreeNode[];
  childrenState: SchemaTreeChildrenState;
  error: AppError | null;
};

export type QueryTab = {
  id: string;
  title: string;
  connectionId: ConnectionId | null;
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
};

export type ConnectionDialogState = {
  mode: "create" | "edit";
  config: ConnectionConfig;
} | null;

import type {
  AppError,
  CellValue,
  ColumnMeta,
  ConnectionConfig,
  ConnectionId,
  ExportFormat,
  LocalQueryResult,
  QueryBatch,
  QueryExportResult,
  QueryParam,
  QueryStats,
  SchemaNode,
} from "../bindings";
import type { LocalFilter } from "../utils/columnProfile";
import type { ExplainPlan } from "../utils/explain";
import type { JsonPathSegment } from "../utils/jsonPath";
import type { DetectedParameter, ParameterInput } from "../utils/params";

export type ResultView = "results" | "explain";

export type QueryRunKind = "query" | "explain";

export type WatchIntervalMs = 1000 | 2000 | 5000 | 10000;

export const WATCH_INTERVALS: ReadonlyArray<WatchIntervalMs> = [
  1000, 2000, 5000, 10000,
];

export type WatchState = {
  enabled: boolean;
  intervalMs: WatchIntervalMs;
  lastTickAt: number | null;
  pausedReason: string | null;
};

export type WatchHighlights = {
  changedCells: Set<string>;
  addedRows: Set<number>;
  removedCount: number;
  /** Monotonic highlight nonce so repeated flashes restart their CSS animation. */
  generation: number;
};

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

export type StagedInsertRow = {
  id: string;
  /** `null` means SQL DEFAULT (column omitted from INSERT); SQL NULL is `{ type: "null" }`. */
  values: Array<CellValue | null>;
};

export type ParameterPromptState = {
  sql: string;
  placeholders: DetectedParameter[];
  preserveQuickFilter: boolean;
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

export type LocalSqlState = {
  /** Whether the Local SQL bar is open for this tab. */
  open: boolean;
  /** Result version whose snapshot is ready in the backend, or null. */
  snapshotVersion: number | null;
  /** Snapshot creation is in flight. */
  preparing: boolean;
  /** A local snapshot query is in flight. */
  running: boolean;
  /** Input SQL in the Local SQL bar. */
  sql: string;
  /** Latest local query output; null shows the original remote result set. */
  result: LocalQueryResult | null;
  error: AppError | null;
};

export type VirtualColumn = {
  id: string;
  /** Result-column index of the source JSON/JSONB (or JSON text) cell. */
  sourceColumnIndex: number;
  sourceColumnName: string;
  path: JsonPathSegment[];
  name: string;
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
  /** Live client-side columns extracted from JSON/text cells; never persisted. */
  virtualColumns: VirtualColumn[];
  batches: QueryBatch[];
  rowCount: number;
  /** Monotonic per-tab identifier for the currently loaded remote result set. */
  resultVersion: number;
  /** Local SQL (in-memory SQLite) bar/snapshot state; never persisted. */
  localSql: LocalSqlState;
  stats: QueryStats | null;
  error: AppError | null;
  lastExecutedSql: string | null;
  /** Last applied quick-filter WHERE expression for this tab (empty = none). */
  quickFilter: string;
  /** Base SQL before the quick filter was applied, used to clear/replace it. */
  quickFilterBaseSql: string | null;
  /** Recent quick-filter expressions applied on this tab, newest first. */
  quickFilterHistory: string[];
  /** Opt-in inline column profile bars under visible headers (default off). */
  profileBars: boolean;
  /** Instant client-side filters over loaded rows; never sent to the database. */
  localFilters: LocalFilter[];
  edits: Record<string, StagedEdit>;
  stagedInserts: StagedInsertRow[];
  /** Original flat result-row indexes staged for DELETE. */
  stagedDeletes: number[];
  reviewOpen: boolean;
  explain: ExplainPlan | null;
  resultView: ResultView;
  runKind: QueryRunKind | null;
  explainAnalyze: boolean;
  /** Last-used parameter prompt inputs per placeholder token for this tab (in memory). */
  parameterValues: Record<string, ParameterInput>;
  /** Pending parameter prompt for this tab, if a run is waiting for values. */
  parameterPrompt: ParameterPromptState | null;
  /** Bindings from the last executed query (reused by Watch refreshes). */
  lastQueryParams: QueryParam[] | null;
  /** Per-tab Watch mode state (in memory; never persisted). */
  watch: WatchState;
  /** Current transient Watch highlight markers, cleared after the animation. */
  watchHighlights: WatchHighlights | null;
  exportState: ExportJobState | null;
};

export type ConnectionDialogState = {
  mode: "create" | "edit";
  config: ConnectionConfig;
} | null;

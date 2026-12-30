import type {
  CellValue,
  ColumnMeta,
  LocalQueryResult,
} from "../bindings";
import { invokeCommand } from "./invoke";

export function resultSnapshotCreate(
  snapshotId: string,
  columns: ColumnMeta[],
  rows: CellValue[][],
): Promise<void> {
  return invokeCommand<void>("result_snapshot_create", {
    snapshotId,
    columns,
    rows,
  });
}

export function resultSnapshotQuery(
  snapshotId: string,
  sql: string,
  rowCap: number | null = null,
): Promise<LocalQueryResult> {
  return invokeCommand<LocalQueryResult>("result_snapshot_query", {
    snapshotId,
    sql,
    rowCap,
  });
}

export function resultSnapshotDrop(snapshotId: string): Promise<void> {
  return invokeCommand<void>("result_snapshot_drop", { snapshotId });
}

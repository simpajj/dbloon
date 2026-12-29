import type { Workbook, WorkbookQuery } from "../bindings";
import { invokeCommand } from "./invoke";

export function workbookList(): Promise<Workbook[]> {
  return invokeCommand<Workbook[]>("workbook_list");
}

export function workbookListQueries(workbookId: string): Promise<WorkbookQuery[]> {
  return invokeCommand<WorkbookQuery[]>("workbook_list_queries", { workbookId });
}

export function workbookCreate(name: string): Promise<Workbook> {
  return invokeCommand<Workbook>("workbook_create", { name });
}

export function workbookRename(workbookId: string, name: string): Promise<Workbook> {
  return invokeCommand<Workbook>("workbook_rename", { workbookId, name });
}

export function workbookDelete(workbookId: string): Promise<boolean> {
  return invokeCommand<boolean>("workbook_delete", { workbookId });
}

export function workbookSaveQuery(
  workbookId: string,
  title: string,
  sql: string,
): Promise<WorkbookQuery> {
  return invokeCommand<WorkbookQuery>("workbook_save_query", { workbookId, title, sql });
}

export function workbookUpdateQuery(
  queryId: string,
  update: { title?: string; sql?: string },
): Promise<WorkbookQuery> {
  return invokeCommand<WorkbookQuery>("workbook_update_query", {
    queryId,
    title: update.title ?? null,
    sql: update.sql ?? null,
  });
}

export function workbookDeleteQuery(queryId: string): Promise<boolean> {
  return invokeCommand<boolean>("workbook_delete_query", { queryId });
}

export function workbookReorderQueries(
  workbookId: string,
  queryIds: string[],
): Promise<void> {
  return invokeCommand<void>("workbook_reorder_queries", { workbookId, queryIds });
}

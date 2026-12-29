import { save } from "@tauri-apps/plugin-dialog";
import type {
  ConnectionId,
  ExportFormat,
  QueryExportResult,
} from "../bindings";
import { invokeCommand } from "./invoke";

export const EXPORT_FORMAT_LABELS: Record<ExportFormat, string> = {
  csv: "CSV",
  json: "JSON",
  jsonl: "JSON Lines",
};

export const EXPORT_FORMAT_FILTER_NAMES: Record<ExportFormat, string> = {
  csv: "CSV file",
  json: "JSON file",
  jsonl: "JSON Lines file",
};

export async function chooseExportDestination(
  format: ExportFormat,
  defaultFileName?: string,
  title = "Export Query Results",
): Promise<string | null> {
  return save({
    title,
    defaultPath: defaultFileName ?? `dbloon-export.${format}`,
    filters: [
      {
        name: EXPORT_FORMAT_FILTER_NAMES[format],
        extensions: [format],
      },
    ],
    canCreateDirectories: true,
  });
}

export function queryExport(args: {
  connectionId: ConnectionId;
  databaseName?: string | null;
  sql: string;
  format: ExportFormat;
  destinationPath: string;
  queryId: string;
}): Promise<QueryExportResult> {
  return invokeCommand<QueryExportResult>("query_export", {
    ...args,
    databaseName: args.databaseName ?? null,
  });
}

import { Channel } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type {
  ExportFormat,
  ImportPreview,
  ImportProgress,
  ImportRequest,
  ImportResult,
} from "../bindings";
import { invokeCommand } from "./invoke";

export const IMPORT_FORMAT_LABELS: Record<ExportFormat, string> = {
  csv: "CSV",
  json: "JSON",
  jsonl: "JSON Lines",
};

const IMPORT_FILE_FILTERS = [
  { name: "CSV file", extensions: ["csv"] },
  { name: "JSON file", extensions: ["json"] },
  { name: "JSON Lines file", extensions: ["jsonl", "ndjson"] },
];

export async function chooseImportSourceFile(): Promise<string | null> {
  const selected = await open({
    title: "Choose File to Import",
    multiple: false,
    directory: false,
    filters: IMPORT_FILE_FILTERS,
  });
  if (typeof selected === "string") return selected;
  if (Array.isArray(selected)) return selected[0] ?? null;
  return null;
}

export function importPreviewFile(args: {
  sourcePath: string;
  format: ExportFormat;
  hasHeader: boolean;
  delimiter: string | null;
  limit?: number;
}): Promise<ImportPreview> {
  return invokeCommand<ImportPreview>("import_preview_file", {
    sourcePath: args.sourcePath,
    format: args.format,
    hasHeader: args.hasHeader,
    delimiter: args.delimiter,
    limit: args.limit ?? null,
  });
}

export async function tableImport(
  request: ImportRequest,
  onProgress: (progress: ImportProgress) => void,
): Promise<ImportResult> {
  const channel = new Channel<ImportProgress>();
  channel.onmessage = onProgress;
  return invokeCommand<ImportResult>("table_import", {
    request,
    onProgress: channel,
  });
}

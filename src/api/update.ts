import type { BatchUpdateRequest, BatchUpdateResult } from "../bindings";
import { invokeCommand } from "./invoke";

export function executeBatchUpdate(
  request: BatchUpdateRequest,
): Promise<BatchUpdateResult> {
  return invokeCommand<BatchUpdateResult>("execute_batch_update", { request });
}

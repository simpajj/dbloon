import type { WorkspaceTab } from "../bindings";
import { invokeCommand } from "./invoke";

export function workspaceLoadTabs(): Promise<WorkspaceTab[]> {
  return invokeCommand<WorkspaceTab[]>("workspace_load_tabs");
}

export function workspaceSaveTabs(
  tabs: WorkspaceTab[],
  activeTabId: string | null,
): Promise<void> {
  return invokeCommand<void>("workspace_save_tabs", { tabs, activeTabId });
}

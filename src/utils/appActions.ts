import { isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** Must match `MENU_ACTION_EVENT` in `src-tauri/src/menu.rs`. */
export const MENU_ACTION_EVENT = "menu-action";

/** DOM events used to route menu actions to mounted components. */
export const RUN_REQUEST_EVENT = "dbloon:run-request";
export const FORMAT_REQUEST_EVENT = "dbloon:format-request";
export const EXPORT_REQUEST_EVENT = "dbloon:export-request";
export const TOGGLE_SIDEBAR_EVENT = "dbloon:toggle-sidebar";
export const QUICK_SWITCHER_REQUEST_EVENT = "dbloon:quick-switcher-request";

export const APP_ACTIONS = [
  "new-tab",
  "close-tab",
  "new-connection",
  "export-results",
  "run-query",
  "cancel-query",
  "explain-query",
  "format-sql",
  "commit-edits",
  "quick-switcher",
  "toggle-sidebar",
] as const;

export type AppAction = (typeof APP_ACTIONS)[number];

const APP_ACTION_SET: ReadonlySet<string> = new Set(APP_ACTIONS);

/**
 * Native menu accelerators are handled by AppKit and normally swallow the key
 * event before the webview sees it. Some configurations can still deliver both
 * a menu event and a DOM keydown for the same shortcut, so actions are gated by
 * a short per-action dedupe window.
 */
export const APP_ACTION_DEDUPE_MS = 100;

export function parseMenuAction(payload: unknown): AppAction | null {
  if (typeof payload === "string") {
    return APP_ACTION_SET.has(payload) ? (payload as AppAction) : null;
  }
  if (typeof payload === "object" && payload !== null) {
    const action = (payload as { action?: unknown }).action;
    if (typeof action === "string" && APP_ACTION_SET.has(action)) {
      return action as AppAction;
    }
  }
  return null;
}

export type ActionGate = {
  allow: (action: AppAction, now?: number) => boolean;
  reset: () => void;
};

export function createActionGate(windowMs = APP_ACTION_DEDUPE_MS): ActionGate {
  const lastTriggered = new Map<AppAction, number>();
  return {
    allow(action, now = Date.now()) {
      const previous = lastTriggered.get(action);
      if (previous !== undefined && now - previous < windowMs) {
        return false;
      }
      lastTriggered.set(action, now);
      return true;
    },
    reset() {
      lastTriggered.clear();
    },
  };
}

export type KeyboardShortcutLike = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
};

/** Maps a macOS command-key event to the shared app action, if any. */
export function actionForKeyboardEvent(
  event: KeyboardShortcutLike,
): AppAction | null {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (event.shiftKey) {
    if (key === "e") return "explain-query";
    if (key === "f") return "format-sql";
    return null;
  }
  switch (key) {
    case "t":
      return "new-tab";
    case "w":
      return "close-tab";
    case "n":
      return "new-connection";
    case "k":
      return "quick-switcher";
    case "b":
      return "toggle-sidebar";
    case ".":
      return "cancel-query";
    case "s":
      return "commit-edits";
    default:
      return null;
  }
}

/** Subscribes to native menu action events from Rust. No-op outside Tauri. */
export async function listenForMenuActions(
  handler: (action: AppAction) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return () => {};
  }
  return listen<string>(MENU_ACTION_EVENT, (event) => {
    const action = parseMenuAction(event.payload);
    if (action) handler(action);
  });
}

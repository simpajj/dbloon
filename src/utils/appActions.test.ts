import { describe, expect, it } from "vitest";
import {
  actionForKeyboardEvent,
  APP_ACTIONS,
  createActionGate,
  listenForMenuActions,
  parseMenuAction,
} from "./appActions";

describe("app menu actions", () => {
  it("parses valid string and object payloads and ignores unknown actions", () => {
    for (const action of APP_ACTIONS) {
      expect(parseMenuAction(action)).toBe(action);
      expect(parseMenuAction({ action })).toBe(action);
    }
    expect(parseMenuAction("not-an-action")).toBeNull();
    expect(parseMenuAction({ action: "not-an-action" })).toBeNull();
    expect(parseMenuAction(null)).toBeNull();
    expect(parseMenuAction(42)).toBeNull();
  });

  it("dedupes rapid duplicate actions per action while allowing other actions", () => {
    const gate = createActionGate(100);
    expect(gate.allow("new-tab", 1_000)).toBe(true);
    expect(gate.allow("new-tab", 1_040)).toBe(false);
    expect(gate.allow("quick-switcher", 1_045)).toBe(true);
    expect(gate.allow("new-tab", 1_100)).toBe(true);
    gate.reset();
    expect(gate.allow("new-tab", 1_101)).toBe(true);
  });

  it("maps macOS keyboard shortcuts to app actions", () => {
    const base = {
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(actionForKeyboardEvent({ ...base, key: "t" })).toBe("new-tab");
    expect(actionForKeyboardEvent({ ...base, key: "w" })).toBe("close-tab");
    expect(actionForKeyboardEvent({ ...base, key: "n" })).toBe("new-connection");
    expect(actionForKeyboardEvent({ ...base, key: "k" })).toBe("quick-switcher");
    expect(actionForKeyboardEvent({ ...base, key: "b" })).toBe("toggle-sidebar");
    expect(actionForKeyboardEvent({ ...base, key: "." })).toBe("cancel-query");
    expect(actionForKeyboardEvent({ ...base, key: "s" })).toBe("commit-edits");
    expect(
      actionForKeyboardEvent({ ...base, key: "e", shiftKey: true }),
    ).toBe("explain-query");
    expect(
      actionForKeyboardEvent({ ...base, key: "f", shiftKey: true }),
    ).toBe("format-sql");
    expect(
      actionForKeyboardEvent({ ...base, key: "F", shiftKey: true }),
    ).toBe("format-sql");
    expect(
      actionForKeyboardEvent({ ...base, key: "s", shiftKey: true }),
    ).toBeNull();
    expect(
      actionForKeyboardEvent({ ...base, key: "t", altKey: true }),
    ).toBeNull();
    expect(
      actionForKeyboardEvent({
        ...base,
        metaKey: false,
        ctrlKey: false,
        key: "t",
      }),
    ).toBeNull();
  });

  it("is a no-op outside the Tauri webview", async () => {
    const unlisten = await listenForMenuActions(() => {
      throw new Error("must not run outside Tauri");
    });
    expect(typeof unlisten).toBe("function");
    unlisten();
  });
});

import { describe, expect, it } from "vitest";
import {
  formatTabLabel,
  tabConnectionBadge,
  tabDisplayTitle,
  type TabLabelSource,
} from "./tabs";

const baseTab: TabLabelSource = {
  title: "Query 1",
  customTitle: null,
  connectionId: "conn-1",
};

describe("tab labels", () => {
  it("uses default title with connection name badge", () => {
    expect(tabDisplayTitle(baseTab)).toBe("Query 1");
    expect(formatTabLabel(baseTab, "localhost", true)).toBe("Query 1 · localhost");
    expect(tabConnectionBadge("conn-1", "localhost", true)).toEqual({
      label: "localhost",
      kind: "connected",
      disconnected: false,
    });
  });

  it("keeps the connection badge alongside a custom title", () => {
    const custom = { ...baseTab, customTitle: "  Orders report  " };
    expect(tabDisplayTitle(custom)).toBe("Orders report");
    expect(formatTabLabel(custom, "localhost")).toBe("Orders report · localhost");
    // Blank custom titles fall back to the default title.
    expect(tabDisplayTitle({ ...baseTab, customTitle: "   " })).toBe("Query 1");
  });

  it("shows Unbound for tabs without a connection", () => {
    const unbound = { ...baseTab, connectionId: null };
    expect(formatTabLabel(unbound, "localhost")).toBe("Query 1 · Unbound");
    expect(tabConnectionBadge(null, "localhost", true)).toEqual({
      label: "Unbound",
      kind: "unbound",
      disconnected: false,
    });
  });

  it("marks disconnected and deleted connections as disconnected", () => {
    expect(tabConnectionBadge("conn-1", "localhost", false)).toEqual({
      label: "localhost",
      kind: "disconnected",
      disconnected: true,
    });
    const deleted = tabConnectionBadge("missing-id", null, false);
    expect(deleted.kind).toBe("missing");
    expect(deleted.disconnected).toBe(true);
    expect(deleted.label).toBe("Missing connection");
  });
});

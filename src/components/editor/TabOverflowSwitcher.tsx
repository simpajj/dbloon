import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../common/Icons";
import {
  filterTabSwitcherItems,
  shouldShowTabSwitcherFilter,
  type TabSwitcherItem,
} from "../../utils/tabSwitcher";
import type { TabConnectionBadgeKind } from "../../utils/tabs";

function statusDotClass(status: TabConnectionBadgeKind): string {
  switch (status) {
    case "connected":
      return "bg-success";
    case "disconnected":
    case "missing":
      return "bg-warn";
    case "unbound":
      return "bg-faint";
  }
}

function statusLabel(status: TabConnectionBadgeKind): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "disconnected":
      return "Disconnected";
    case "missing":
      return "Missing connection";
    case "unbound":
      return "Unbound";
  }
}

export function TabOverflowSwitcher({
  items,
  activeTabId,
  onSelect,
}: {
  items: TabSwitcherItem[];
  activeTabId: string | null;
  onSelect: (tabId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(
    null,
  );
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const showFilter = shouldShowTabSwitcherFilter(items.length);
  const filtered = useMemo(
    () => filterTabSwitcherItems(items, query),
    [items, query],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const onMouseDown = (event: MouseEvent) => {
      if (
        rootRef.current &&
        !rootRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onResize = () => setOpen(false);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  useEffect(() => {
    if (open && showFilter) {
      inputRef.current?.focus();
    }
  }, [open, showFilter]);

  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center">
      <button
        type="button"
        className="btn btn-ghost btn-icon shrink-0"
        title="Switch tab (all open tabs)"
        aria-label="Switch tab"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          const rect = rootRef.current?.getBoundingClientRect();
          if (rect) {
            setPosition({
              top: rect.bottom + 6,
              right: Math.max(8, window.innerWidth - rect.right),
            });
          }
          setOpen(true);
        }}
      >
        <Icon name="chevronDown" size={11} />
      </button>
      {open && position ? (
        <div
          role="dialog"
          aria-label="Open tabs"
          style={{
            position: "fixed",
            top: position.top,
            right: position.right,
          }}
          className="z-[80] w-[292px] max-w-[calc(100vw-16px)] overflow-hidden rounded-[8px] border border-border-strong bg-panel shadow-[var(--shadow)]"
        >
          <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5">
            <span className="text-[9.5px] font-semibold uppercase tracking-[0.08em] text-muted">
              Open Tabs
            </span>
            <span className="tabular-nums text-[10px] text-faint">
              {items.length}
            </span>
          </div>
          {showFilter ? (
            <div className="border-b border-border p-1.5">
              <input
                ref={inputRef}
                className="input h-[24px] text-[11px]"
                value={query}
                placeholder="Filter tabs…"
                aria-label="Filter open tabs"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          ) : null}
          <div
            role="listbox"
            aria-label="Open tabs"
            className="max-h-[320px] overflow-y-auto p-1"
          >
            {filtered.length === 0 ? (
              <div className="px-2 py-3 text-center text-[11px] text-faint">
                No matching tabs
              </div>
            ) : (
              filtered.map((item) => {
                const active = item.id === activeTabId;
                const databaseLabel = item.databaseName ?? "Default";
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left ${
                      active
                        ? "bg-[var(--selection)] text-fg"
                        : "text-fg hover:bg-[var(--hover)]"
                    }`}
                    title={`${item.title} · ${item.connectionLabel} · ${statusLabel(
                      item.connectionStatus,
                    )} · ${databaseLabel}`}
                    onClick={() => {
                      onSelect(item.id);
                      setOpen(false);
                    }}
                  >
                    <span
                      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(
                        item.connectionStatus,
                      )}`}
                      title={statusLabel(item.connectionStatus)}
                      aria-hidden
                    />
                    <span className="min-w-0 flex-1 truncate text-[11.5px]">
                      {item.title}
                    </span>
                    <span
                      className="max-w-[92px] shrink-0 truncate rounded-[3px] bg-[var(--subtle-fill)] px-1.5 py-[1px] text-[9.5px] text-muted"
                      title={`Database: ${databaseLabel}`}
                    >
                      {databaseLabel}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

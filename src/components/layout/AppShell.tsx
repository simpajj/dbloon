import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Sidebar } from "./Sidebar";
import { QueryWorkspace } from "../editor/QueryWorkspace";
import { EmptyWorkspace } from "../editor/EmptyWorkspace";
import { ResultsPane } from "../results/ResultsPane";
import { useQueriesStore } from "../../stores/queries";
import { TOGGLE_SIDEBAR_EVENT } from "../../utils/appActions";

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 480;
const EDITOR_MIN = 110;
const RESULTS_MIN = 130;

export function AppShell() {
  const [sidebarWidth, setSidebarWidth] = useState(264);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [editorHeight, setEditorHeight] = useState(260);
  const mainRef = useRef<HTMLElement>(null);
  const hasOpenTabs = useQueriesStore((state) => state.tabs.length > 0);
  const titlebarInsetLeft = isTauri() && !sidebarOpen;

  useEffect(() => {
    const onToggleSidebar = () => setSidebarOpen((open) => !open);
    window.addEventListener(TOGGLE_SIDEBAR_EVENT, onToggleSidebar);
    return () => window.removeEventListener(TOGGLE_SIDEBAR_EVENT, onToggleSidebar);
  }, []);

  useEffect(() => {
    const onResize = () => {
      const height = mainRef.current?.clientHeight ?? 0;
      if (height > 0) {
        setEditorHeight((current) =>
          Math.max(EDITOR_MIN, Math.min(current, height - RESULTS_MIN - 3)),
        );
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const startSidebarResize = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.max(
        SIDEBAR_MIN,
        Math.min(SIDEBAR_MAX, startWidth + moveEvent.clientX - startX),
      );
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const startEditorResize = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = editorHeight;
    const containerHeight = mainRef.current?.clientHeight ?? 0;
    const maxHeight = Math.max(
      EDITOR_MIN,
      containerHeight - RESULTS_MIN - 3,
    );
    const onMove = (moveEvent: PointerEvent) => {
      const raw = startHeight + moveEvent.clientY - startY;
      const upper = containerHeight > 0 ? maxHeight : raw;
      setEditorHeight(Math.max(EDITOR_MIN, Math.min(upper, raw)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-bg text-fg">
      <div className="flex min-h-0 flex-1">
        {sidebarOpen ? (
          <>
            <aside
              className="min-w-0 shrink-0 overflow-hidden"
              style={{ width: sidebarWidth }}
            >
              <Sidebar />
            </aside>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              className="w-[3px] shrink-0 cursor-col-resize bg-border transition-colors hover:bg-accent/70"
              onPointerDown={startSidebarResize}
            />
          </>
        ) : null}
        <main ref={mainRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
          {hasOpenTabs ? (
            <>
              <section
                className="flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden"
                style={{ height: editorHeight }}
              >
                <QueryWorkspace titlebarInsetLeft={titlebarInsetLeft} />
              </section>
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize results pane"
                className="h-[3px] shrink-0 cursor-row-resize bg-border transition-colors hover:bg-accent/70"
                onPointerDown={startEditorResize}
              />
              <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <ResultsPane />
              </section>
            </>
          ) : (
            <EmptyWorkspace />
          )}
        </main>
      </div>
    </div>
  );
}

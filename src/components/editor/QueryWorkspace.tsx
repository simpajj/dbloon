import { useEffect, useRef, useState } from "react";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { ParameterPromptModal } from "./ParameterPromptModal";
import { SqlEditor } from "./SqlEditor";
import { TabOverflowSwitcher } from "./TabOverflowSwitcher";
import { SaveToWorkbookModal } from "../workbooks/SaveToWorkbookModal";
import {
  runQueryExecute,
  useQueryExecution,
} from "../../hooks/useQueryExecution";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import type { QueryTab } from "../../types/ui";
import {
  tabConnectionBadge,
  tabDisplayTitle,
} from "../../utils/tabs";
import { selectedSidebarDatabase } from "../../utils/databaseSelection";
import {
  connectionEnvironment,
  environmentPresentation,
  isAlertEnvironment,
} from "../../utils/environment";
import { saveLinkedWorkbookTab } from "../../utils/workbookSave";
import type { TabSwitcherItem } from "../../utils/tabSwitcher";

export function QueryWorkspace({
  titlebarInsetLeft = false,
}: {
  titlebarInsetLeft?: boolean;
}) {
  const tabs = useQueriesStore((state) => state.tabs);
  const activeTabId = useQueriesStore((state) => state.activeTabId);
  const createTab = useQueriesStore((state) => state.createTab);
  const closeTab = useQueriesStore((state) => state.closeTab);
  const setActiveTab = useQueriesStore((state) => state.setActiveTab);
  const moveTab = useQueriesStore((state) => state.moveTab);
  const updateSql = useQueriesStore((state) => state.updateSql);
  const setExplainAnalyze = useQueriesStore((state) => state.setExplainAnalyze);
  const setTabCustomTitle = useQueriesStore((state) => state.setTabCustomTitle);
  const setTabConnection = useQueriesStore((state) => state.setTabConnection);
  const setTabDatabase = useQueriesStore((state) => state.setTabDatabase);
  const closeParameterPrompt = useQueriesStore(
    (state) => state.closeParameterPrompt,
  );
  const setTabParameterValues = useQueriesStore(
    (state) => state.setTabParameterValues,
  );
  const configs = useConnectionsStore((state) => state.configs);
  const sessions = useConnectionsStore((state) => state.sessions);

  const { execute, explain, cancel } = useQueryExecution();

  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [contextMenu, setContextMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
  } | null>(null);
  const [saveTargetTabId, setSaveTargetTabId] = useState<string | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const tabScrollRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const scrollHideTimerRef = useRef<number | null>(null);

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(event.target as Node)
      ) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (renamingTabId && !tabs.some((tab) => tab.id === renamingTabId)) {
      setRenamingTabId(null);
    }
  }, [renamingTabId, tabs]);

  useEffect(() => {
    if (!activeTabId) return;
    const frame = window.requestAnimationFrame(() => {
      tabRefs.current
        .get(activeTabId)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTabId, tabs.length]);

  useEffect(() => {
    return () => {
      if (scrollHideTimerRef.current !== null) {
        window.clearTimeout(scrollHideTimerRef.current);
      }
    };
  }, []);

  const scrollTabIntoView = (tabId: string) => {
    tabRefs.current
      .get(tabId)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const handleTabScroll = () => {
    const element = tabScrollRef.current;
    if (!element) return;
    element.dataset.scrolling = "true";
    if (scrollHideTimerRef.current !== null) {
      window.clearTimeout(scrollHideTimerRef.current);
    }
    scrollHideTimerRef.current = window.setTimeout(() => {
      if (tabScrollRef.current) delete tabScrollRef.current.dataset.scrolling;
      scrollHideTimerRef.current = null;
    }, 700);
  };

  const handleSwitcherSelect = (tabId: string) => {
    setActiveTab(tabId);
    window.requestAnimationFrame(() => scrollTabIntoView(tabId));
  };

  const handleNewTab = () => {
    const connectionId =
      useConnectionsStore.getState().activeConnectionId ?? null;
    const databaseName = selectedSidebarDatabase(connectionId);
    createTab(connectionId, "", { databaseName });
  };

  const handleCloseTab = (tabId: string) => {
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    if (tab?.running) {
      void cancel(tabId);
    }
    closeTab(tabId);
  };

  const beginRename = (tab: QueryTab) => {
    setActiveTab(tab.id);
    setRenamingTabId(tab.id);
    setRenameDraft(tab.customTitle ?? tabDisplayTitle(tab));
    setContextMenu(null);
  };

  const commitRename = (tab: QueryTab) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === tab.title) {
      setTabCustomTitle(tab.id, null);
    } else {
      setTabCustomTitle(tab.id, trimmed);
    }
    setRenamingTabId(null);
  };

  const openContextMenu = (
    tab: QueryTab,
    x: number,
    y: number,
  ) => {
    setActiveTab(tab.id);
    const menuWidth = 220;
    const menuHeight = 300;
    setContextMenu({
      tabId: tab.id,
      x: Math.max(4, Math.min(x, window.innerWidth - menuWidth - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - menuHeight - 4)),
    });
  };

  const contextTab = contextMenu
    ? tabs.find((tab) => tab.id === contextMenu.tabId) ?? null
    : null;

  const switcherItems: TabSwitcherItem[] = tabs.map((tab) => {
    const config = tab.connectionId
      ? configs.find((item) => item.id === tab.connectionId)
      : undefined;
    const connected = tab.connectionId ? !!sessions[tab.connectionId] : false;
    const badge = tabConnectionBadge(
      tab.connectionId,
      config?.name ?? null,
      connected,
    );
    const databaseName =
      tab.databaseName ??
      (config
        ? config.driver === "sqlite"
          ? "main"
          : config.database.trim().length > 0
            ? config.database
            : null
        : null);
    return {
      id: tab.id,
      title: tabDisplayTitle(tab),
      connectionLabel: badge.label,
      connectionStatus: badge.kind,
      databaseName,
    };
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="relative flex h-10 shrink-0 items-stretch bg-panel2"
        data-tauri-drag-region
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 z-0 h-px bg-border"
        />
        {titlebarInsetLeft ? (
          <div
            data-tauri-drag-region
            aria-hidden
            className="h-full w-[76px] shrink-0"
          />
        ) : null}
        <div
          ref={tabScrollRef}
          data-tauri-drag-region
          className="tab-scroll relative z-10 flex min-w-0 flex-1 items-center self-stretch overflow-x-auto overflow-y-hidden py-1.5"
          onScroll={handleTabScroll}
        >
          <div
            role="tablist"
            aria-label="Query tabs"
            data-tauri-drag-region
            className="flex h-full min-w-max items-center gap-1 px-1.5"
          >
            {tabs.map((tab, index) => {
              const active = tab.id === activeTabId;
              const config = tab.connectionId
                ? configs.find((item) => item.id === tab.connectionId)
                : undefined;
              const connected = tab.connectionId
                ? !!sessions[tab.connectionId]
                : false;
              const badge = tabConnectionBadge(
                tab.connectionId,
                config?.name ?? null,
                connected,
              );
              const environment = connectionEnvironment(config);
              const environmentView = environmentPresentation(environment);
              const alertEnvironment = isAlertEnvironment(environment);
              const linked = !!(tab.workbookId && tab.workbookQueryId);
              const workbookDirty =
                linked &&
                (tab.workbookSavedSql === null || tab.workbookSavedSql !== tab.sql);
              const displayTitle = tabDisplayTitle(tab);
              const isRenaming = renamingTabId === tab.id;

              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  data-tab-id={tab.id}
                  ref={(element) => {
                    if (element) tabRefs.current.set(tab.id, element);
                    else tabRefs.current.delete(tab.id);
                  }}
                  draggable={!isRenaming}
                  className={`group relative flex h-[28px] min-w-[130px] max-w-[220px] shrink-0 cursor-default select-none items-center gap-1.5 rounded-[7px] border px-3 text-[11.5px] ${
                    active
                      ? "tab-active z-10 border-[var(--tab-edge)] text-fg"
                      : "border-transparent text-muted hover:bg-[var(--tab-hover)] hover:text-fg"
                  }`}
                  title={`${displayTitle} · ${badge.label}${
                    environment !== "none" ? ` · ${environmentView.label}` : ""
                  }${config?.readOnly ? " · read-only" : ""}${
                    badge.disconnected ? " (disconnected)" : ""
                  }`}
                  onClick={() => setActiveTab(tab.id)}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      event.stopPropagation();
                      handleCloseTab(tab.id);
                    }
                  }}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openContextMenu(tab, event.clientX, event.clientY);
                  }}
                  onDragStart={(event) => {
                    event.dataTransfer.setData("text/plain", tab.id);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const draggedId = event.dataTransfer.getData("text/plain");
                    if (draggedId && draggedId !== tab.id) {
                      moveTab(draggedId, index);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setActiveTab(tab.id);
                    }
                  }}
                >
                  {active ? (
                    <span
                      aria-hidden
                      className={`pointer-events-none absolute inset-0 rounded-[7px] ${
                        alertEnvironment
                          ? environmentView.tabTopBorderClass
                          : "shadow-[inset_0_2px_0_var(--accent)]"
                      }`}
                    />
                  ) : null}
                  {tab.running ? <Spinner /> : null}
                  {isRenaming ? (
                    <input
                      autoFocus
                      className="relative z-10 h-[20px] min-w-0 flex-1 rounded-[3px] border border-accent/60 bg-input px-1 text-[11.5px] text-fg outline-none"
                      value={renameDraft}
                      aria-label="Tab name"
                      onFocus={(event) => event.currentTarget.select()}
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={() => commitRename(tab)}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitRename(tab);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          setRenamingTabId(null);
                        }
                      }}
                    />
                  ) : (
                    <span
                      className={`relative z-10 min-w-0 flex-1 truncate ${
                        active ? "font-medium" : ""
                      }`}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        beginRename(tab);
                      }}
                    >
                      {displayTitle}
                    </span>
                  )}
                  {alertEnvironment ? (
                    <span
                      className={`relative z-10 shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[8px] font-semibold uppercase tracking-[0.06em] ${environmentView.pillClass}`}
                      title={`${environmentView.label} environment`}
                    >
                      {environmentView.shortLabel ?? environmentView.label}
                    </span>
                  ) : null}
                  {linked ? (
                    <span
                      className={`relative z-10 h-1.5 w-1.5 shrink-0 rounded-full ${
                        workbookDirty ? "bg-warn" : "bg-success"
                      }`}
                      title={
                        workbookDirty
                          ? "Unsaved workbook query changes (⌘S to save)"
                          : "Saved in workbook"
                      }
                      aria-label={workbookDirty ? "Unsaved workbook changes" : "Saved in workbook"}
                    />
                  ) : null}
                  <span
                    className={`relative z-10 flex max-w-[78px] shrink-0 items-center gap-1 rounded-[3px] px-1 py-[1px] text-[9px] ${
                      badge.disconnected
                        ? "text-warn"
                        : badge.kind === "unbound"
                          ? "text-faint"
                          : "text-muted"
                    }`}
                    title={
                      badge.disconnected
                        ? "Connection is disconnected or deleted — right-click the tab to reassign it"
                        : `Connection: ${badge.label}`
                    }
                  >
                    {badge.kind === "connected" ? (
                      <span className="inline-block h-1 w-1 shrink-0 rounded-full bg-success" />
                    ) : badge.disconnected ? (
                      <span className="inline-block h-1 w-1 shrink-0 rounded-full bg-warn" />
                    ) : null}
                    <span className="truncate">{badge.label}</span>
                  </span>
                  <button
                    type="button"
                    className={`relative z-10 flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] transition-opacity hover:bg-[var(--subtle-fill-hover)] ${
                      active
                        ? "opacity-100"
                        : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
                    }`}
                    title="Close tab (⌘W)"
                    aria-label={`Close ${displayTitle}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleCloseTab(tab.id);
                    }}
                  >
                    <Icon name="x" size={10} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        <div
          data-tauri-drag-region
          className="relative z-20 flex h-full shrink-0 items-center gap-0.5 px-1.5"
        >
          <TabOverflowSwitcher
            items={switcherItems}
            activeTabId={activeTabId}
            onSelect={handleSwitcherSelect}
          />
          <button
            type="button"
            className="btn btn-ghost btn-icon shrink-0"
            title="New query tab (⌘T)"
            aria-label="New query tab"
            onClick={handleNewTab}
          >
            <Icon name="plus" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {activeTab ? (
          <SqlEditor
            key={activeTab.id}
            tab={activeTab}
            onExecute={(statement) => void execute(activeTab.id, statement)}
            onExplain={(statement) => void explain(activeTab.id, statement)}
            onExplainAnalyzeChange={(analyze) =>
              setExplainAnalyze(activeTab.id, analyze)
            }
            onCancel={() => void cancel(activeTab.id)}
            onSqlChange={(sql) => updateSql(activeTab.id, sql)}
            onDatabaseChange={(databaseName) =>
              setTabDatabase(activeTab.id, databaseName)
            }
            onSaveToWorkbook={() => setSaveTargetTabId(activeTab.id)}
            onSaveWorkbook={() => void saveLinkedWorkbookTab(activeTab.id)}
          />
        ) : null}
      </div>

      {contextMenu && contextTab ? (
        <div
          ref={contextMenuRef}
          role="menu"
          aria-label="Tab actions"
          className="fixed z-[70] w-[212px] max-h-[70vh] overflow-auto rounded-[6px] border border-border-strong bg-panel p-1 shadow-[var(--shadow)]"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
            onClick={() => beginRename(contextTab)}
          >
            <Icon name="edit" size={10} />
            <span>Rename</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
            onClick={() => {
              setSaveTargetTabId(contextTab.id);
              setContextMenu(null);
            }}
          >
            <Icon name="copy" size={10} />
            <span>Save to Workbook…</span>
          </button>
          <div className="my-1 border-t border-border" />
          <div className="px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em] text-faint">
            Reassign connection
          </div>
          {configs.length === 0 ? (
            <div className="px-2 py-1 text-[10px] text-faint">
              No saved connections
            </div>
          ) : (
            configs.map((config) => {
              const selected = contextTab.connectionId === config.id;
              return (
                <button
                  key={config.id}
                  type="button"
                  role="menuitem"
                  className={`flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] hover:bg-[var(--hover)] ${
                    selected ? "text-accent" : "text-fg"
                  }`}
                  onClick={() => {
                    setTabConnection(
                      contextTab.id,
                      config.id,
                      config.driver === "sqlite" ? "main" : config.database,
                    );
                    setContextMenu(null);
                  }}
                >
                  <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                    {selected ? <Icon name="check" size={9} /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {config.name || "Untitled"}
                  </span>
                </button>
              );
            })
          )}
          <button
            type="button"
            role="menuitem"
            className={`flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] hover:bg-[var(--hover)] ${
              contextTab.connectionId === null ? "text-accent" : "text-fg"
            }`}
            onClick={() => {
              setTabConnection(contextTab.id, null, null);
              setContextMenu(null);
            }}
          >
            <span className="flex h-3 w-3 shrink-0 items-center justify-center">
              {contextTab.connectionId === null ? <Icon name="check" size={9} /> : null}
            </span>
            <span>Unbind</span>
          </button>
          <div className="my-1 border-t border-border" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-1.5 rounded-[4px] px-2 py-1 text-left text-[10.5px] text-fg hover:bg-[var(--hover)]"
            onClick={() => {
              setContextMenu(null);
              handleCloseTab(contextTab.id);
            }}
          >
            <Icon name="x" size={10} />
            <span>Close</span>
          </button>
        </div>
      ) : null}

      {saveTargetTabId ? (
        <SaveToWorkbookModal
          key={saveTargetTabId}
          tabId={saveTargetTabId}
          onClose={() => setSaveTargetTabId(null)}
        />
      ) : null}

      {activeTab?.parameterPrompt ? (
        <ParameterPromptModal
          key={`${activeTab.id}:${activeTab.parameterPrompt.sql}`}
          sql={activeTab.parameterPrompt.sql}
          placeholders={activeTab.parameterPrompt.placeholders}
          savedValues={activeTab.parameterValues}
          onCancel={() => closeParameterPrompt(activeTab.id)}
          onRun={(values, params) => {
            const prompt = activeTab.parameterPrompt;
            if (!prompt) return;
            setTabParameterValues(activeTab.id, values);
            closeParameterPrompt(activeTab.id);
            void runQueryExecute(activeTab.id, prompt.sql, {
              preserveQuickFilter: prompt.preserveQuickFilter,
              params,
            });
          }}
        />
      ) : null}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { ParameterPromptModal } from "./ParameterPromptModal";
import { SqlEditor } from "./SqlEditor";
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

export function QueryWorkspace() {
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-stretch border-b border-border bg-panel2">
        <div
          className="flex min-w-0 flex-1 items-stretch overflow-x-auto"
          role="tablist"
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
                tabIndex={0}
                draggable={!isRenaming}
                className={`group flex h-8 min-w-[130px] max-w-[260px] cursor-default select-none items-center gap-1.5 border-r border-border px-2.5 text-[11.5px] ${
                  active
                    ? alertEnvironment
                      ? `bg-bg text-fg ${environmentView.tabTopBorderClass}`
                      : "bg-bg text-fg shadow-[inset_0_2px_0_var(--accent)]"
                    : "text-muted hover:bg-[var(--hover)] hover:text-fg"
                }`}
                title={`${displayTitle} · ${badge.label}${
                  environment !== "none" ? ` · ${environmentView.label}` : ""
                }${config?.readOnly ? " · read-only" : ""}${
                  badge.disconnected ? " (disconnected)" : ""
                }`}
                onClick={() => setActiveTab(tab.id)}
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
                {tab.running ? <Spinner /> : null}
                {isRenaming ? (
                  <input
                    autoFocus
                    className="h-[20px] min-w-0 flex-1 rounded-[3px] border border-accent/60 bg-input px-1 text-[11.5px] text-fg outline-none"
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
                    className="min-w-0 flex-1 truncate"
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
                    className={`shrink-0 rounded-[3px] border px-1 py-[0.5px] text-[8px] font-semibold uppercase tracking-[0.06em] ${environmentView.pillClass}`}
                    title={`${environmentView.label} environment`}
                  >
                    {environmentView.shortLabel ?? environmentView.label}
                  </span>
                ) : null}
                {linked ? (
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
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
                  className={`flex max-w-[92px] shrink-0 items-center gap-1 rounded-[3px] px-1 py-[1px] text-[9px] ${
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
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] hover:bg-[var(--active)] ${
                    active
                      ? "opacity-70 hover:opacity-100"
                      : "opacity-0 group-hover:opacity-80"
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
        <button
          type="button"
          className="btn btn-ghost btn-icon m-1 shrink-0"
          title="New query tab (⌘T)"
          aria-label="New query tab"
          onClick={handleNewTab}
        >
          <Icon name="plus" />
        </button>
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

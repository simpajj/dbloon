import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { SqlEditor } from "./SqlEditor";
import { useQueryExecution } from "../../hooks/useQueryExecution";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";

export function QueryWorkspace() {
  const tabs = useQueriesStore((state) => state.tabs);
  const activeTabId = useQueriesStore((state) => state.activeTabId);
  const createTab = useQueriesStore((state) => state.createTab);
  const closeTab = useQueriesStore((state) => state.closeTab);
  const setActiveTab = useQueriesStore((state) => state.setActiveTab);
  const updateSql = useQueriesStore((state) => state.updateSql);
  const setExplainAnalyze = useQueriesStore((state) => state.setExplainAnalyze);

  const { execute, explain, cancel } = useQueryExecution();

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

  const handleNewTab = () => {
    const connectionId = useConnectionsStore.getState().activeConnectionId;
    createTab(connectionId ?? null);
  };

  const handleCloseTab = (tabId: string) => {
    const tab = useQueriesStore.getState().tabs.find((item) => item.id === tabId);
    if (tab?.running) {
      void cancel(tabId);
    }
    closeTab(tabId);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-stretch border-b border-border bg-panel2">
        <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto" role="tablist">
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={active}
                tabIndex={0}
                className={`group flex h-8 min-w-[108px] max-w-[210px] cursor-default select-none items-center gap-1.5 border-r border-border px-2.5 text-[11.5px] ${
                  active
                    ? "bg-bg text-fg shadow-[inset_0_2px_0_var(--accent)]"
                    : "text-muted hover:bg-[var(--hover)] hover:text-fg"
                }`}
                onClick={() => setActiveTab(tab.id)}
                onDoubleClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setActiveTab(tab.id);
                  }
                }}
              >
                {tab.running ? <Spinner /> : null}
                <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                <button
                  type="button"
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] hover:bg-[var(--active)] ${
                    active ? "opacity-70 hover:opacity-100" : "opacity-0 group-hover:opacity-80"
                  }`}
                  title="Close tab (⌘W)"
                  aria-label={`Close ${tab.title}`}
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
            onExplainAnalyzeChange={(analyze) => setExplainAnalyze(activeTab.id, analyze)}
            onCancel={() => void cancel(activeTab.id)}
            onSqlChange={(sql) => updateSql(activeTab.id, sql)}
          />
        ) : null}
      </div>
    </div>
  );
}

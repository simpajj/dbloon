import { useEffect, useState } from "react";
import type { Workbook, WorkbookQuery } from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { useConnectionsStore } from "../../stores/connections";
import { useQueriesStore } from "../../stores/queries";
import { useWorkbooksStore } from "../../stores/workbooks";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";

function defaultDatabaseForConnection(connectionId: string | null): string | null {
  if (!connectionId) return null;
  const config = useConnectionsStore
    .getState()
    .configs.find((item) => item.id === connectionId);
  if (!config) return null;
  return config.driver === "sqlite" ? "main" : config.database;
}

export function openWorkbookQueryInTab(
  workbook: Workbook,
  query: WorkbookQuery,
): string {
  const connections = useConnectionsStore.getState();
  const queries = useQueriesStore.getState();
  const activeTab = queries.tabs.find((tab) => tab.id === queries.activeTabId);
  const connectionId =
    activeTab?.connectionId ?? connections.activeConnectionId;
  const databaseName =
    activeTab && connectionId && activeTab.connectionId === connectionId
      ? (activeTab.databaseName ?? defaultDatabaseForConnection(connectionId))
      : defaultDatabaseForConnection(connectionId);
  return queries.createTab(connectionId, query.sql, {
    databaseName,
    customTitle: query.title,
    workbookId: workbook.id,
    workbookQueryId: query.id,
    workbookSavedSql: query.sql,
  });
}

type NameDialogState =
  | { mode: "create" }
  | { mode: "rename"; workbook: Workbook }
  | null;

export function WorkbooksPanel() {
  const workbooks = useWorkbooksStore((state) => state.workbooks);
  const queriesByWorkbook = useWorkbooksStore((state) => state.queriesByWorkbook);
  const loaded = useWorkbooksStore((state) => state.loaded);
  const loading = useWorkbooksStore((state) => state.loading);
  const error = useWorkbooksStore((state) => state.error);
  const load = useWorkbooksStore((state) => state.load);
  const createWorkbook = useWorkbooksStore((state) => state.createWorkbook);
  const renameWorkbook = useWorkbooksStore((state) => state.renameWorkbook);
  const deleteWorkbook = useWorkbooksStore((state) => state.deleteWorkbook);
  const deleteQuery = useWorkbooksStore((state) => state.deleteQuery);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [nameDialog, setNameDialog] = useState<NameDialogState>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Workbook | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!loaded && !loading) void load();
  }, [loaded, loading, load]);

  const openCreateDialog = () => {
    setDialogError(null);
    setNameDraft("");
    setNameDialog({ mode: "create" });
  };

  const openRenameDialog = (workbook: Workbook) => {
    setDialogError(null);
    setNameDraft(workbook.name);
    setNameDialog({ mode: "rename", workbook });
  };

  const handleSaveName = async () => {
    if (!nameDialog || savingName) return;
    const name = nameDraft.trim();
    if (!name) {
      setDialogError("Workbook name must not be empty.");
      return;
    }
    setSavingName(true);
    setDialogError(null);
    try {
      if (nameDialog.mode === "create") {
        const created = await createWorkbook(name);
        setExpanded((current) => ({ ...current, [created.id]: true }));
      } else {
        await renameWorkbook(nameDialog.workbook.id, name);
      }
      setSavingName(false);
      setNameDialog(null);
    } catch (caught) {
      setDialogError(normalizeAppError(caught).message);
      setSavingName(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await deleteWorkbook(deleteTarget.id);
      setDeleteTarget(null);
    } catch {
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  };

  const toggleWorkbook = (workbookId: string) => {
    setExpanded((current) => ({
      ...current,
      [workbookId]: !current[workbookId],
    }));
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-1 border-b border-border px-2 py-1.5">
        <span className="text-[10px] text-faint">
          {workbooks.length} {workbooks.length === 1 ? "workbook" : "workbooks"}
        </span>
        <button
          type="button"
          className="btn btn-ghost h-[20px] px-1.5 text-[10px]"
          title="New workbook"
          onClick={openCreateDialog}
        >
          <Icon name="plus" size={10} />
          New
        </button>
      </div>

      {error ? (
        <div className="mx-2 mt-2 rounded-[5px] border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] text-danger">
          <div className="break-words">{error.message}</div>
          <button
            type="button"
            className="btn mt-1 h-[19px] text-[10px]"
            onClick={() => void load()}
          >
            Retry
          </button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto px-1 py-1.5">
        {loading && workbooks.length === 0 ? (
          <div className="flex items-center gap-2 px-2 py-2 text-[11px] text-muted">
            <Spinner /> Loading workbooks…
          </div>
        ) : null}
        {!loading && loaded && workbooks.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-faint">
            <div>No workbooks yet.</div>
            <div className="mt-1 text-[10px]">
              Save any query tab to a workbook to keep it connection-independent.
            </div>
          </div>
        ) : null}

        {workbooks.map((workbook) => {
          const queries = queriesByWorkbook[workbook.id] ?? [];
          const isOpen = !!expanded[workbook.id];
          return (
            <div key={workbook.id} className="mb-0.5">
              <div
                role="button"
                tabIndex={0}
                className="group flex h-[24px] cursor-default items-center gap-1 rounded-[4px] px-1 text-[12px] hover:bg-[var(--hover)]"
                onClick={() => toggleWorkbook(workbook.id)}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  openRenameDialog(workbook);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    toggleWorkbook(workbook.id);
                  }
                }}
                title="Click to expand · double-click to rename"
              >
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-faint">
                  <Icon
                    name={isOpen ? "chevronDown" : "chevronRight"}
                    size={11}
                  />
                </span>
                <Icon name="folder" size={12} className="shrink-0 text-accent" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {workbook.name}
                </span>
                <span className="shrink-0 text-[9.5px] text-faint">
                  {queries.length}
                </span>
                <span className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100">
                  <button
                    type="button"
                    className="flex h-4 w-4 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg"
                    title="Rename workbook"
                    aria-label={`Rename ${workbook.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      openRenameDialog(workbook);
                    }}
                  >
                    <Icon name="edit" size={9} />
                  </button>
                  <button
                    type="button"
                    className="flex h-4 w-4 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-danger"
                    title="Delete workbook"
                    aria-label={`Delete ${workbook.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      setDeleteTarget(workbook);
                    }}
                  >
                    <Icon name="trash" size={9} />
                  </button>
                </span>
              </div>

              {isOpen ? (
                <div className="mt-0.5">
                  {queries.length === 0 ? (
                    <div
                      className="py-1 text-[10px] text-faint"
                      style={{ paddingLeft: 26 }}
                    >
                      No saved queries yet.
                    </div>
                  ) : (
                    queries.map((query) => (
                      <div
                        key={query.id}
                        role="button"
                        tabIndex={0}
                        className="group flex h-[22px] cursor-default items-center gap-1.5 rounded-[4px] pr-1 text-[11.5px] hover:bg-[var(--hover)]"
                        style={{ paddingLeft: 26 }}
                        title={`Open ${query.title}`}
                        onClick={() =>
                          openWorkbookQueryInTab(workbook, query)
                        }
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          openWorkbookQueryInTab(workbook, query);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            openWorkbookQueryInTab(workbook, query);
                          }
                        }}
                      >
                        <Icon
                          name="edit"
                          size={10}
                          className="shrink-0 text-muted"
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {query.title}
                        </span>
                        <button
                          type="button"
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-muted opacity-0 hover:bg-[var(--active)] hover:text-danger group-hover:opacity-100"
                          title="Delete saved query"
                          aria-label={`Delete ${query.title}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            void deleteQuery(workbook.id, query.id);
                          }}
                        >
                          <Icon name="x" size={9} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      {nameDialog ? (
        <Modal
          title={nameDialog.mode === "create" ? "New Workbook" : "Rename Workbook"}
          widthClass="w-[340px]"
          onClose={() => {
            if (!savingName) setNameDialog(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn"
                onClick={() => setNameDialog(null)}
                disabled={savingName}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveName()}
                disabled={savingName || nameDraft.trim().length === 0}
              >
                {savingName ? <Spinner /> : null}
                {nameDialog.mode === "create" ? "Create" : "Rename"}
              </button>
            </>
          }
        >
          <label className="block text-[11px] text-muted">
            Workbook name
            <input
              autoFocus
              className="input mt-1"
              value={nameDraft}
              disabled={savingName}
              onChange={(event) => setNameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void handleSaveName();
                }
              }}
              placeholder="e.g. Reporting"
            />
          </label>
          {dialogError ? (
            <div className="mt-2 text-[10.5px] text-danger">{dialogError}</div>
          ) : null}
        </Modal>
      ) : null}

      {deleteTarget ? (
        <Modal
          title="Delete Workbook"
          widthClass="w-[360px]"
          onClose={() => {
            if (!deleting) setDeleteTarget(null);
          }}
          footer={
            <>
              <button
                type="button"
                className="btn"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmDelete()}
                disabled={deleting}
              >
                {deleting ? <Spinner /> : null}
                Delete
              </button>
            </>
          }
        >
          <p className="text-[12px]">
            Delete workbook{" "}
            <span className="font-semibold">{deleteTarget.name}</span>?
          </p>
          <p className="mt-1 text-[11px] text-muted">
            All saved queries in this workbook will also be deleted. Open tabs are
            not closed.
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

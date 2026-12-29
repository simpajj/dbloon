import { useEffect, useState } from "react";
import { normalizeAppError } from "../../api/invoke";
import { useQueriesStore } from "../../stores/queries";
import { useWorkbooksStore } from "../../stores/workbooks";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";
import { tabDisplayTitle } from "../../utils/tabs";

const NEW_WORKBOOK_VALUE = "__new__";

export function SaveToWorkbookModal({
  tabId,
  onClose,
}: {
  tabId: string;
  onClose: () => void;
}) {
  const tab = useQueriesStore(
    (state) => state.tabs.find((item) => item.id === tabId) ?? null,
  );
  const workbooks = useWorkbooksStore((state) => state.workbooks);
  const loaded = useWorkbooksStore((state) => state.loaded);
  const loading = useWorkbooksStore((state) => state.loading);
  const load = useWorkbooksStore((state) => state.load);
  const createWorkbook = useWorkbooksStore((state) => state.createWorkbook);
  const saveQuery = useWorkbooksStore((state) => state.saveQuery);

  const [target, setTarget] = useState<string>(NEW_WORKBOOK_VALUE);
  const [newWorkbookName, setNewWorkbookName] = useState("");
  const [queryTitle, setQueryTitle] = useState(() =>
    tab ? tabDisplayTitle(tab) : "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loaded && !loading) void load();
  }, [loaded, loading, load]);

  useEffect(() => {
    if (target !== NEW_WORKBOOK_VALUE) return;
    if (workbooks.length > 0 && tab?.workbookId) {
      const exists = workbooks.some((item) => item.id === tab.workbookId);
      if (exists) setTarget(tab.workbookId);
    }
  }, [target, workbooks, tab?.workbookId]);

  useEffect(() => {
    if (target !== NEW_WORKBOOK_VALUE) return;
    if (workbooks.length > 0 && !tab?.workbookId) {
      setTarget(workbooks[0].id);
    }
  }, [target, workbooks, tab?.workbookId]);

  if (!tab) return null;

  const handleSave = async () => {
    if (saving) return;
    const title = queryTitle.trim();
    if (!title) {
      setError("Query name must not be empty.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      let workbookId = target;
      if (target === NEW_WORKBOOK_VALUE) {
        const name = newWorkbookName.trim();
        if (!name) {
          setError("Workbook name must not be empty.");
          setSaving(false);
          return;
        }
        const workbook = await createWorkbook(name);
        workbookId = workbook.id;
      }
      const saved = await saveQuery(workbookId, title, tab.sql);
      useQueriesStore.getState().linkTabToWorkbook(tabId, {
        workbookId: saved.workbookId,
        workbookQueryId: saved.id,
        savedSql: saved.sql,
        customTitle: title,
      });
      setSaving(false);
      onClose();
    } catch (caught) {
      setError(normalizeAppError(caught).message);
      setSaving(false);
    }
  };

  return (
    <Modal
      title="Save to Workbook"
      widthClass="w-[420px]"
      onClose={() => {
        if (!saving) onClose();
      }}
      footer={
        <>
          <button
            type="button"
            className="btn"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleSave()}
            disabled={
              saving ||
              queryTitle.trim().length === 0 ||
              (target === NEW_WORKBOOK_VALUE && newWorkbookName.trim().length === 0)
            }
          >
            {saving ? <Spinner className="border-white/40 border-t-white" /> : null}
            Save
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <label className="block text-[11px] text-muted">
          Workbook
          <select
            className="input mt-1"
            value={target}
            disabled={saving || loading}
            onChange={(event) => setTarget(event.target.value)}
          >
            {workbooks.map((workbook) => (
              <option key={workbook.id} value={workbook.id}>
                {workbook.name}
              </option>
            ))}
            <option value={NEW_WORKBOOK_VALUE}>New workbook…</option>
          </select>
        </label>

        {target === NEW_WORKBOOK_VALUE ? (
          <label className="block text-[11px] text-muted">
            New workbook name
            <input
              className="input mt-1"
              value={newWorkbookName}
              disabled={saving}
              onChange={(event) => setNewWorkbookName(event.target.value)}
              placeholder="e.g. Reporting"
              autoFocus
            />
          </label>
        ) : null}

        <label className="block text-[11px] text-muted">
          Query name
          <input
            className="input mt-1"
            value={queryTitle}
            disabled={saving}
            onChange={(event) => setQueryTitle(event.target.value)}
            placeholder="e.g. Active users"
          />
        </label>

        {error ? (
          <div className="rounded-[5px] border border-danger/40 bg-danger/10 p-1.5 text-[10.5px] text-danger">
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

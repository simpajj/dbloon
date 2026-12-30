import { useReadOnlyGuardStore } from "../../stores/readOnlyGuard";
import { environmentPresentation } from "../../utils/environment";
import { Icon } from "./Icons";
import { Modal } from "./Modal";

export function ReadOnlyConfirmationModalHost() {
  const pending = useReadOnlyGuardStore((state) => state.pending);
  const resolveConfirmation = useReadOnlyGuardStore(
    (state) => state.resolveConfirmation,
  );
  if (!pending) return null;

  const environment = environmentPresentation(pending.environment);
  const hasEnvironmentTag = pending.environment !== "none";

  return (
    <Modal
      title="Read-only connection guardrail"
      widthClass="w-[560px]"
      onClose={() => resolveConfirmation(false)}
      footer={
        <>
          <button
            type="button"
            className="btn"
            onClick={() => resolveConfirmation(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn border-danger/50 bg-danger/10 text-danger hover:bg-danger/15"
            onClick={() => resolveConfirmation(true)}
          >
            Run Anyway
          </button>
        </>
      }
    >
      <div className="space-y-3 text-[12px]">
        <div className="flex items-start gap-2 rounded-[6px] border border-danger/40 bg-danger/10 px-2.5 py-2 text-danger">
          <Icon name="lock" size={13} className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 font-medium">
              <span>
                {pending.connectionName
                  ? `Connection “${pending.connectionName}” is marked read-only.`
                  : "This connection is marked read-only."}
              </span>
              {hasEnvironmentTag ? (
                <span
                  className={`rounded-[3px] border px-1 py-[0.5px] text-[9px] font-semibold uppercase tracking-[0.06em] ${environment.pillClass}`}
                >
                  {environment.label}
                </span>
              ) : null}
            </div>
            <div className="mt-1 text-[11px] text-fg/80">
              This statement is not classified as read-only and may modify data
              or schema.
            </div>
          </div>
        </div>
        <div>
          <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-[0.08em] text-faint">
            Statement
          </div>
          <pre className="max-h-[220px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-border bg-input px-2.5 py-2 font-mono text-[11px] leading-relaxed text-fg">
            {pending.sql}
          </pre>
        </div>
        <p className="text-[11px] text-muted">
          Choose <span className="font-medium text-fg">Run Anyway</span> to send
          this statement to the connection, or{" "}
          <span className="font-medium text-fg">Cancel</span> to leave it
          unexecuted.
        </p>
      </div>
    </Modal>
  );
}

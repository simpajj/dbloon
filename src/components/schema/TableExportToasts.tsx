import { useEffect, useState } from "react";
import { EXPORT_FORMAT_LABELS } from "../../api/export";
import { cancelTableExport } from "../../hooks/useTableExport";
import {
  useTableExportsStore,
  type TableExportJob,
} from "../../stores/tableExports";
import { exportFileBasename } from "../../utils/exportTable";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}:${seconds.toString().padStart(2, "0")}` : `${totalSeconds}s`;
}

function DismissButton({ onDismiss }: { onDismiss: () => void }) {
  return (
    <button
      type="button"
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg"
      title="Dismiss export status"
      aria-label="Dismiss export status"
      onClick={onDismiss}
    >
      <Icon name="x" size={9} />
    </button>
  );
}

function TableExportToast({
  job,
  dismiss,
}: {
  job: TableExportJob;
  dismiss: (queryId: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const onDismiss = () => dismiss(job.queryId);

  useEffect(() => {
    if (job.status !== "running") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [job.status]);

  useEffect(() => {
    if (job.status !== "success" && job.status !== "canceled") return;
    const timer = window.setTimeout(() => dismiss(job.queryId), 6000);
    return () => window.clearTimeout(timer);
  }, [job.status, job.queryId, dismiss]);

  if (job.status === "running") {
    const elapsed = formatElapsed(now - job.startedAt);
    return (
      <div
        role="status"
        className="pointer-events-auto flex items-center gap-2 rounded-[7px] border border-border-strong bg-panel px-2.5 py-2 shadow-[var(--shadow)]"
      >
        <Spinner />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11px] font-medium">
            Exporting {job.tableName}
          </div>
          <div className="text-[10px] text-muted">
            {EXPORT_FORMAT_LABELS[job.format]} · {elapsed}
          </div>
        </div>
        <button
          type="button"
          className="btn btn-ghost h-[20px] px-1.5 text-[10px]"
          disabled={job.canceling}
          title="Cancel export"
          onClick={() => void cancelTableExport(job.queryId)}
        >
          {job.canceling ? "Canceling…" : "Cancel"}
        </button>
      </div>
    );
  }

  if (job.status === "success" && job.result) {
    const filename = exportFileBasename(
      job.result.destinationPath || job.destinationPath,
    );
    const rows = job.result.rowsExported;
    return (
      <div
        role="status"
        className="pointer-events-auto flex items-start gap-2 rounded-[7px] border border-success/35 bg-panel px-2.5 py-2 shadow-[var(--shadow)]"
      >
        <Icon
          name="check"
          size={12}
          className="mt-0.5 shrink-0 text-success"
        />
        <div className="min-w-0 flex-1">
          <div
            className="truncate text-[11px] font-medium"
            title={job.result.destinationPath || job.destinationPath}
          >
            Exported {filename}
          </div>
          <div className="text-[10px] text-muted">
            {rows} {rows === 1 ? "row" : "rows"} ·{" "}
            {EXPORT_FORMAT_LABELS[job.format]}
          </div>
        </div>
        <DismissButton onDismiss={onDismiss} />
      </div>
    );
  }

  if (job.status === "canceled") {
    return (
      <div
        role="status"
        className="pointer-events-auto flex items-start gap-2 rounded-[7px] border border-warn/40 bg-panel px-2.5 py-2 shadow-[var(--shadow)]"
      >
        <Icon name="alert" size={12} className="mt-0.5 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11px] font-medium">
            Export canceled
          </div>
          <div className="truncate text-[10px] text-muted">
            {job.tableName} · no file was saved
          </div>
        </div>
        <DismissButton onDismiss={onDismiss} />
      </div>
    );
  }

  if (job.status === "error" && job.error) {
    const error = job.error;
    return (
      <div
        role="alert"
        className="pointer-events-auto flex items-start gap-2 rounded-[7px] border border-danger/45 bg-panel px-2.5 py-2 shadow-[var(--shadow)]"
      >
        <Icon name="alert" size={12} className="mt-0.5 shrink-0 text-danger" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-[3px] bg-danger/15 px-1 py-[1px] font-mono text-[8.5px] font-semibold uppercase tracking-wide text-danger">
              {error.code}
            </span>
            <span className="min-w-0 break-words text-[11px] font-medium text-danger">
              Export failed · {job.tableName}
            </span>
          </div>
          <div className="mt-0.5 break-words text-[10.5px] text-danger/90">
            {error.message}
          </div>
          {error.sqlState !== null ||
          error.nativeCode !== null ||
          error.position !== null ? (
            <div className="mt-0.5 flex flex-wrap gap-x-2 font-mono text-[9px] text-muted">
              {error.sqlState !== null ? (
                <span>SQLSTATE {error.sqlState}</span>
              ) : null}
              {error.nativeCode !== null ? (
                <span>code {error.nativeCode}</span>
              ) : null}
              {error.position !== null ? (
                <span>position {error.position}</span>
              ) : null}
            </div>
          ) : null}
          {error.detail ? (
            <div className="mt-0.5 break-words text-[10px] text-fg/80">
              <span className="text-muted">Detail: </span>
              {error.detail}
            </div>
          ) : null}
          {error.hint ? (
            <div className="mt-0.5 break-words text-[10px] text-fg/80">
              <span className="text-muted">Hint: </span>
              {error.hint}
            </div>
          ) : null}
        </div>
        <DismissButton onDismiss={onDismiss} />
      </div>
    );
  }

  return null;
}

export function TableExportToasts() {
  const jobs = useTableExportsStore((state) => state.jobs);
  const dismiss = useTableExportsStore((state) => state.dismiss);

  if (jobs.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed bottom-3 right-3 z-[70] flex w-[340px] max-w-[calc(100vw-24px)] flex-col gap-2"
      aria-live="polite"
    >
      {jobs.map((job) => (
        <TableExportToast
          key={job.queryId}
          job={job}
          dismiss={dismiss}
        />
      ))}
    </div>
  );
}

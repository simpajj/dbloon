import type { AppError } from "../../bindings";
import { Icon } from "../common/Icons";

export function ErrorBanner({
  error,
  onDismiss,
}: {
  error: AppError;
  onDismiss?: () => void;
}) {
  return (
    <div className="flex shrink-0 items-start gap-2 border-b border-danger/35 bg-danger/10 px-2.5 py-2 text-[11px]">
      <Icon name="alert" className="mt-0.5 shrink-0 text-danger" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded-[3px] bg-danger/15 px-1.5 py-[1px] font-mono text-[9.5px] font-semibold uppercase tracking-wide text-danger">
            {error.code}
          </span>
          <span className="min-w-0 break-words font-medium text-danger">{error.message}</span>
        </div>
        {error.sqlState !== null || error.nativeCode !== null || error.position !== null ? (
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-muted">
            {error.sqlState !== null ? (
              <span>
                SQLSTATE <span className="font-mono text-fg">{error.sqlState}</span>
              </span>
            ) : null}
            {error.nativeCode !== null ? (
              <span>
                Native code <span className="font-mono text-fg">{error.nativeCode}</span>
              </span>
            ) : null}
            {error.position !== null ? (
              <span>
                Position <span className="font-mono text-fg">{error.position}</span>
              </span>
            ) : null}
          </div>
        ) : null}
        {error.detail ? (
          <div className="mt-1 break-words text-[11px] text-fg/85">
            <span className="text-muted">Detail: </span>
            {error.detail}
          </div>
        ) : null}
        {error.hint ? (
          <div className="mt-0.5 break-words text-[11px] text-fg/85">
            <span className="text-muted">Hint: </span>
            {error.hint}
          </div>
        ) : null}
      </div>
      {onDismiss ? (
        <button
          type="button"
          className="btn btn-ghost btn-icon h-[20px] w-[20px] shrink-0"
          title="Dismiss error"
          aria-label="Dismiss error"
          onClick={onDismiss}
        >
          <Icon name="x" size={10} />
        </button>
      ) : null}
    </div>
  );
}

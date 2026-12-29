import { useEffect, type ReactNode } from "react";
import { Icon } from "./Icons";

type ModalProps = {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  widthClass?: string;
};

export function Modal({ title, onClose, children, footer, widthClass = "w-[420px]" }: ModalProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`${widthClass} max-w-full max-h-full flex flex-col rounded-[8px] border border-border-strong bg-panel shadow-[0_18px_50px_rgba(0,0,0,0.45)]`}
      >
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3">
          <h2 className="text-[12px] font-semibold tracking-[-0.01em]">{title}</h2>
          <button className="btn btn-ghost btn-icon" onClick={onClose} title="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-3 py-3">{children}</div>
        {footer ? (
          <div className="flex shrink-0 items-center justify-end gap-1.5 border-t border-border bg-panel2 px-3 py-2">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}

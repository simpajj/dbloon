export function Spinner({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-block h-3 w-3 shrink-0 animate-spin rounded-full border border-border-strong border-t-accent ${className}`}
      aria-hidden="true"
    />
  );
}

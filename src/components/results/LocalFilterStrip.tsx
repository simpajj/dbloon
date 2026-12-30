import type { CellValue } from "../../bindings";
import type { LocalFilter } from "../../utils/columnProfile";
import { formatCellValue } from "../../utils/cell";
import { Icon } from "../common/Icons";

function truncate(value: string, maxLength = 34): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function filterValueLabel(value: CellValue): string {
  switch (value.type) {
    case "null":
      return "NULL";
    case "bool":
      return value.value ? "true" : "false";
    case "i64":
      return value.value;
    case "f64":
      return formatCellValue(value);
    case "text":
    case "json":
      return `'${truncate(value.value).replace(/'/g, "''")}'`;
    case "bytes":
      return "<binary>";
  }
}

export function LocalFilterStrip({
  filters,
  totalRows,
  filteredRows,
  onRemove,
  onClear,
}: {
  filters: readonly LocalFilter[];
  totalRows: number;
  filteredRows: number;
  onRemove: (columnIndex: number) => void;
  onClear: () => void;
}) {
  if (filters.length === 0) return null;
  return (
    <div className="flex h-6 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-panel px-2 text-[10px] text-muted">
      <Icon name="filter" size={9} className="shrink-0 text-accent" />
      <span className="shrink-0 text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
        Local
      </span>
      {filters.map((filter) => (
        <span
          key={filter.columnIndex}
          className="flex h-[18px] shrink-0 items-center gap-1 rounded-full border border-accent/30 bg-accent/10 px-1.5 text-[10px] text-fg"
        >
          <span className="max-w-[110px] truncate font-mono">
            {filter.columnName}
          </span>
          <span className="text-faint">
            {filter.value.type === "null" ? "IS" : "="}
          </span>
          <span className="max-w-[130px] truncate font-mono text-fg/90">
            {filterValueLabel(filter.value)}
          </span>
          <button
            type="button"
            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] text-muted hover:bg-[var(--active)] hover:text-fg"
            title={`Clear local filter on ${filter.columnName}`}
            aria-label={`Clear local filter on ${filter.columnName}`}
            onClick={() => onRemove(filter.columnIndex)}
          >
            <Icon name="x" size={8} />
          </button>
        </span>
      ))}
      <span className="ml-auto shrink-0 whitespace-nowrap pl-1 tabular-nums text-faint">
        {filteredRows} of {totalRows} {totalRows === 1 ? "row" : "rows"}
      </span>
      <button
        type="button"
        className="btn btn-ghost h-[18px] shrink-0 px-1.5 text-[9.5px] text-muted"
        title="Clear all local filters"
        onClick={onClear}
      >
        Clear
      </button>
    </div>
  );
}

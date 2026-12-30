import type { RefObject } from "react";
import type { CellValue, ColumnMeta } from "../../bindings";
import {
  filterValuesEqual,
  type ColumnProfile,
  type LocalFilter,
  type ProfileHistogramBucket,
} from "../../utils/columnProfile";
import { formatCellValue } from "../../utils/cell";
import { Icon } from "../common/Icons";

const BAR_COLORS = [
  "var(--accent)",
  "#a78bfa",
  "#34d399",
  "#fbbf24",
  "#f472b6",
  "#22d3ee",
];

function truncateDisplay(value: string, maxLength = 44): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function formatMetricCell(cell: CellValue): string {
  if (cell.type === "null") return "NULL";
  return truncateDisplay(formatCellValue(cell), 34);
}

function histogramMax(buckets: ProfileHistogramBucket[]): number {
  let max = 1;
  for (const bucket of buckets) {
    if (bucket.count > max) max = bucket.count;
  }
  return max;
}

function barSegments(profile: ColumnProfile): Array<{ key: string; percent: number; color: string }> {
  if (profile.numeric && profile.topValues.length === 0) return [];
  const segments: Array<{ key: string; percent: number; color: string }> = [];
  if (profile.nullBucket) {
    segments.push({
      key: "null",
      percent: profile.nullBucket.percent,
      color: "var(--faint)",
    });
  }
  profile.topValues.forEach((bucket, index) => {
    segments.push({
      key: bucket.key,
      percent: bucket.percent,
      color: BAR_COLORS[index % BAR_COLORS.length],
    });
  });
  return segments;
}

/** Tiny stacked/histogram strip rendered at the bottom of a column header. */
export function ColumnProfileBar({ profile }: { profile: ColumnProfile }) {
  if (profile.totalCount === 0) return null;
  if (
    profile.numeric &&
    profile.topValues.length === 0 &&
    profile.numeric.histogram.length > 0
  ) {
    const max = histogramMax(profile.numeric.histogram);
    return (
      <span
        className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[4px] items-end gap-[1px] bg-[var(--subtle-fill)]"
        aria-hidden
      >
        {profile.numeric.histogram.map((bucket, index) => (
          <span
            key={index}
            className="min-w-0 flex-1 bg-accent/75"
            style={{
              height:
                bucket.count > 0
                  ? `${Math.max(18, (bucket.count / max) * 100)}%`
                  : "0%",
            }}
          />
        ))}
      </span>
    );
  }
  const segments = barSegments(profile);
  if (segments.length === 0) return null;
  return (
    <span
      className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[4px] overflow-hidden bg-[var(--subtle-fill)]"
      aria-hidden
    >
      {segments.map((segment) => (
        <span
          key={segment.key}
          style={{
            width: `${Math.min(100, Math.max(0, segment.percent))}%`,
            backgroundColor: segment.color,
          }}
        />
      ))}
    </span>
  );
}

export function ColumnProfilePopover({
  panelRef,
  column,
  profile,
  activeFilter,
  canFilter,
  left,
  top,
  onFilter,
  onClose,
}: {
  panelRef: RefObject<HTMLDivElement>;
  column: ColumnMeta;
  profile: ColumnProfile;
  activeFilter: LocalFilter | null;
  canFilter: boolean;
  left: number;
  top: number;
  onFilter: (value: CellValue) => void;
  onClose: () => void;
}) {
  const valueRows = [
    ...(profile.nullBucket ? [profile.nullBucket] : []),
    ...profile.topValues,
  ];
  const maxHistogramCount = profile.numeric
    ? histogramMax(profile.numeric.histogram)
    : 1;
  const showHistogram =
    profile.numeric !== null && profile.numeric.histogram.length > 0;
  const showEmptyValuesText =
    valueRows.length === 0 && profile.totalCount > 0;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={`Column profile for ${column.name}`}
      className="fixed z-[75] w-[296px] max-h-[min(70vh,460px)] overflow-y-auto rounded-[8px] border border-border-strong bg-panel shadow-[var(--shadow)]"
      style={{ left, top }}
    >
      <div className="flex items-start gap-2 border-b border-border px-2.5 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11px] font-semibold text-fg">
            {column.name}
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[9.5px] text-muted">
            <span className="truncate rounded-[3px] bg-[var(--subtle-fill)] px-1 leading-[14px]">
              {column.typeName}
            </span>
            <span className="shrink-0 tabular-nums">
              {profile.totalCount} {profile.totalCount === 1 ? "row" : "rows"}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] hover:text-fg"
          title="Close profile"
          aria-label="Close column profile"
          onClick={onClose}
        >
          <Icon name="x" size={9} />
        </button>
      </div>

      <div className="grid grid-cols-2 gap-1.5 px-2.5 py-2 text-[10px]">
        <div className="rounded-[5px] border border-border/70 bg-[var(--subtle-fill)]/40 px-2 py-1">
          <div className="text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
            NULL
          </div>
          <div className="mt-0.5 flex items-baseline gap-1 tabular-nums">
            <span className="text-[12px] text-fg">
              {profile.nullPercent.toFixed(1)}%
            </span>
            <span className="text-[9.5px] text-faint">
              {profile.nullCount}/{profile.totalCount}
            </span>
          </div>
        </div>
        <div className="rounded-[5px] border border-border/70 bg-[var(--subtle-fill)]/40 px-2 py-1">
          <div className="text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
            Distinct
          </div>
          <div className="mt-0.5 tabular-nums text-[12px] text-fg">
            {profile.distinctCount}
          </div>
        </div>
        <div className="rounded-[5px] border border-border/70 bg-[var(--subtle-fill)]/40 px-2 py-1">
          <div className="text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
            Min
          </div>
          <div
            className="mt-0.5 truncate font-mono text-[10px] text-fg/90"
            title={profile.min ? formatCellValue(profile.min) : undefined}
          >
            {profile.min ? formatMetricCell(profile.min) : "—"}
          </div>
        </div>
        <div className="rounded-[5px] border border-border/70 bg-[var(--subtle-fill)]/40 px-2 py-1">
          <div className="text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
            Max
          </div>
          <div
            className="mt-0.5 truncate font-mono text-[10px] text-fg/90"
            title={profile.max ? formatCellValue(profile.max) : undefined}
          >
            {profile.max ? formatMetricCell(profile.max) : "—"}
          </div>
        </div>
      </div>

      <div className="border-t border-border px-2.5 py-2">
        <div className="mb-1.5 flex items-center justify-between text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
          <span>Top values</span>
          {canFilter ? (
            <span className="font-normal normal-case tracking-normal text-faint">
              Click to filter locally
            </span>
          ) : null}
        </div>
        {valueRows.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            {valueRows.map((bucket) => {
              const active =
                activeFilter !== null &&
                filterValuesEqual(activeFilter.value, bucket.value);
              const disabled = !canFilter || !bucket.filterable;
              return (
                <button
                  key={bucket.key}
                  type="button"
                  disabled={disabled}
                  className={`relative flex h-[21px] w-full shrink-0 items-center gap-1.5 overflow-hidden rounded-[4px] px-1.5 text-left text-[10px] ${
                    active
                      ? "bg-accent/10 ring-1 ring-inset ring-accent/60"
                      : disabled
                        ? "text-muted"
                        : "hover:bg-[var(--hover)]"
                  } ${disabled ? "cursor-default" : ""}`}
                  title={
                    disabled
                      ? "Binary or oversized values cannot be used as local filters"
                      : `Filter loaded rows where ${column.name} = ${bucket.label}`
                  }
                  onClick={() => onFilter(bucket.value)}
                >
                  <span
                    className="pointer-events-none absolute inset-y-0 left-0 bg-accent/15"
                    style={{
                      width: `${Math.min(100, Math.max(0, bucket.percent))}%`,
                    }}
                    aria-hidden
                  />
                  <span
                    className={`relative min-w-0 flex-1 truncate font-mono ${
                      bucket.value.type === "null" ? "italic text-muted" : ""
                    }`}
                  >
                    {bucket.label}
                  </span>
                  {active ? (
                    <Icon
                      name="check"
                      size={8}
                      className="relative shrink-0 text-accent"
                    />
                  ) : null}
                  <span className="relative shrink-0 tabular-nums text-fg">
                    {bucket.count}
                  </span>
                  <span className="relative w-9 shrink-0 text-right tabular-nums text-faint">
                    {bucket.percent.toFixed(1)}%
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="text-[10px] text-faint">
            {showEmptyValuesText && profile.skippedTopValueCount > 0
              ? "Binary or oversized values omitted."
              : "No non-NULL values to group."}
          </div>
        )}
        {valueRows.length > 0 && profile.skippedTopValueCount > 0 ? (
          <div className="mt-1 text-[9px] text-faint">
            {profile.skippedTopValueCount} binary or oversized{" "}
            {profile.skippedTopValueCount === 1 ? "value" : "values"} omitted
            from top values.
          </div>
        ) : null}
      </div>

      {showHistogram && profile.numeric ? (
        <div className="border-t border-border px-2.5 py-2">
          <div className="mb-1.5 flex items-center justify-between text-[8.5px] font-semibold uppercase tracking-[0.08em] text-faint">
            <span>Distribution</span>
            <span className="font-normal normal-case tracking-normal">
              {profile.numeric.kind === "i64" ? "int64" : "float"}
            </span>
          </div>
          <div className="flex h-11 items-end gap-[2px]">
            {profile.numeric.histogram.map((bucket, index) => (
              <div
                key={index}
                className="min-w-0 flex-1 rounded-t-[2px] bg-accent/65"
                style={{
                  height:
                    bucket.count > 0
                      ? `${Math.max(5, (bucket.count / maxHistogramCount) * 100)}%`
                      : "0%",
                }}
                title={`${bucket.label}: ${bucket.count}`}
              />
            ))}
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-[9px] tabular-nums text-faint">
            <span className="truncate">
              {formatMetricCell(profile.numeric.min)}
            </span>
            <span className="truncate text-right">
              {formatMetricCell(profile.numeric.max)}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

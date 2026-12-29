import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AppError } from "../../bindings";
import type { ExplainNode, ExplainPlan } from "../../utils/explain";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";

type BadgeTone = "warn" | "good" | "danger" | "muted";

function Badge({
  tone,
  title,
  children,
}: {
  tone: BadgeTone;
  title?: string;
  children: ReactNode;
}) {
  const toneClass =
    tone === "warn"
      ? "border-warn/30 bg-warn/15 text-warn"
      : tone === "good"
        ? "border-success/25 bg-success/10 text-success"
        : tone === "danger"
          ? "border-danger/30 bg-danger/15 text-danger"
          : "border-border bg-[var(--active)] text-muted";
  return (
    <span
      className={`inline-flex h-[15px] shrink-0 items-center rounded-[3px] border px-1 text-[9px] font-semibold uppercase tracking-wide ${toneClass}`}
      title={title}
    >
      {children}
    </span>
  );
}

function flattenNodes(nodes: ExplainNode[]): ExplainNode[] {
  const result: ExplainNode[] = [];
  const visit = (node: ExplainNode) => {
    result.push(node);
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return result;
}

function countDescendants(node: ExplainNode): number {
  return node.children.reduce(
    (sum, child) => sum + 1 + countDescendants(child),
    0,
  );
}

function formatCount(value: number): string {
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  if (Math.abs(value) >= 100) return value.toFixed(1);
  return value.toFixed(2);
}

function formatMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  if (ms >= 0.1) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(3)} ms`;
}

function formatPct(pct: number): string {
  if (pct >= 100) return `${pct.toFixed(0)}%`;
  return `${pct.toFixed(1)}%`;
}

function formatRatio(ratio: number | null): string {
  if (ratio === null) return "";
  if (!Number.isFinite(ratio)) return "∞×";
  if (ratio >= 100) return `${Math.round(ratio)}×`;
  return `${ratio.toFixed(1)}×`;
}

function nodeTitle(node: ExplainNode, driver: ExplainPlan["driver"]): string {
  if (driver === "sqlite") return node.detail ?? node.nodeType;
  const parts = [node.nodeType];
  if (node.relationName) {
    let relation = `on ${node.relationName}`;
    if (node.alias && node.alias !== node.relationName) {
      relation += ` ${node.alias}`;
    }
    parts.push(relation);
  }
  if (node.indexName) parts.push(`using ${node.indexName}`);
  return parts.join(" ");
}

function scanBadgeLabel(node: ExplainNode, driver: ExplainPlan["driver"]): string | null {
  if (node.scanKind === "seq") {
    if (driver === "sqlite") {
      return node.nodeType === "SCAN TABLE" ? "SCAN TABLE" : "SCAN";
    }
    return "Seq Scan";
  }
  if (node.scanKind === "index") {
    return driver === "sqlite" ? "SEARCH" : "Index Scan";
  }
  return null;
}

function NodeBadges({
  node,
  driver,
}: {
  node: ExplainNode;
  driver: ExplainPlan["driver"];
}) {
  const scanLabel = scanBadgeLabel(node, driver);
  const highCostLabel =
    node.selfTimePct !== null && node.selfTimePct > 30 ? "Slow" : "High cost";
  const highCostTitle =
    node.selfTimePct !== null || node.selfCostPct !== null
      ? `Self time ${node.selfTimePct !== null ? formatPct(node.selfTimePct) : "n/a"} · self cost ${node.selfCostPct !== null ? formatPct(node.selfCostPct) : "n/a"} of root`
      : undefined;
  return (
    <>
      {scanLabel ? (
        <Badge
          tone={node.scanKind === "seq" ? "warn" : "good"}
          title={node.scanKind === "seq" ? "Sequential/full table scan" : "Index-backed lookup"}
        >
          {scanLabel}
        </Badge>
      ) : null}
      {node.highCost ? (
        <Badge tone="danger" title={highCostTitle}>
          {highCostLabel}
        </Badge>
      ) : null}
      {node.rowMismatch ? (
        <Badge
          tone="warn"
          title={`Estimated ${formatCount(node.planRows ?? 0)} rows, actual ${formatCount(node.actualRows ?? 0)} rows (${formatRatio(node.rowEstimateRatio)} off)`}
        >
          rows {formatRatio(node.rowEstimateRatio)} off
        </Badge>
      ) : null}
    </>
  );
}

function describeRows(node: ExplainNode): string | null {
  if (node.actualRows !== null && node.planRows !== null) {
    return `rows ${formatCount(node.actualRows)} (est ${formatCount(node.planRows)})`;
  }
  if (node.actualRows !== null) return `rows ${formatCount(node.actualRows)}`;
  if (node.planRows !== null) return `est ${formatCount(node.planRows)} rows`;
  return null;
}

function describeTime(node: ExplainNode): string | null {
  if (node.actualTotalTime !== null) {
    const loops =
      node.loops !== null && node.loops > 1
        ? ` × ${formatCount(node.loops)} loops`
        : "";
    return `${formatMs(node.actualTotalTime)}${loops}`;
  }
  if (node.totalCost !== null) return `cost ${formatCount(node.totalCost)}`;
  return null;
}

function rawString(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return typeof value === "string" ? value : null;
}

function rawNumber(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const EXTRA_CONDITION_KEYS = [
  "Index Cond",
  "Recheck Cond",
  "Hash Cond",
  "Merge Cond",
  "Join Filter",
  "TID Cond",
];

function DetailSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-[9.5px] font-semibold uppercase tracking-wide text-faint">
        {title}
      </h3>
      {children}
    </section>
  );
}

function DetailRow({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 text-[10.5px]">
      <span className="shrink-0 text-muted">{label}</span>
      <span className="min-w-0 break-words text-right font-mono text-fg/90">
        {value}
      </span>
    </div>
  );
}

function renderRawJson(raw: Record<string, unknown>): string {
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

export function ExplainView({
  plan,
  running,
  canceling,
  error,
}: {
  plan: ExplainPlan | null;
  running: boolean;
  canceling: boolean;
  error: AppError | null;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const allNodes = useMemo(
    () => (plan ? flattenNodes(plan.roots) : []),
    [plan],
  );
  const collapsibleIds = useMemo(
    () => allNodes.filter((node) => node.children.length > 0).map((node) => node.id),
    [allNodes],
  );

  useEffect(() => {
    setCollapsed(new Set());
    setSelectedId(plan?.roots[0]?.id ?? null);
  }, [plan]);

  if (running) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-[11px] text-muted">
        <Spinner />
        <span>{canceling ? "Canceling explain…" : "Building execution plan…"}</span>
      </div>
    );
  }

  if (!plan) {
    if (error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center text-[11px] text-faint">
          <Icon name="alert" size={16} />
          <span>Explain failed — see the error above.</span>
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
        <Icon name="explain" size={18} className="text-faint" />
        <div className="text-[12px] text-muted">No execution plan yet</div>
        <div className="text-[10.5px] text-faint">
          Explain the selection or statement at the cursor with{" "}
          <span className="font-mono text-fg/80">⌘⇧E</span>
        </div>
      </div>
    );
  }

  const activePlan = plan;
  const selectedNode =
    allNodes.find((node) => node.id === selectedId) ?? activePlan.roots[0] ?? null;
  const nodeCount = allNodes.length;

  const toggleCollapse = (nodeId: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  const renderNode = (node: ExplainNode, depth: number): ReactNode => {
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsed.has(node.id);
    const isSelected = selectedNode?.id === node.id;
    const rowsText = describeRows(node);
    const timeText = describeTime(node);
    const pctText =
      node.selfTimePct !== null
        ? `self ${formatPct(node.selfTimePct)}`
        : node.selfCostPct !== null
          ? `cost ${formatPct(node.selfCostPct)}`
          : null;

    return (
      <div key={node.id} role="none">
        <div
          role="treeitem"
          aria-level={depth + 1}
          aria-selected={isSelected}
          aria-expanded={hasChildren ? !isCollapsed : undefined}
          className={`flex cursor-default items-start gap-1 border-l-2 px-1.5 py-1 ${
            isSelected
              ? "border-accent bg-[var(--active)]"
              : "border-transparent hover:bg-[var(--hover)]"
          }`}
          style={{ paddingLeft: 6 + depth * 14 }}
          onClick={() => setSelectedId(node.id)}
        >
          <button
            type="button"
            className="mt-[1px] flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-[3px] text-muted hover:bg-[var(--active)] disabled:opacity-40"
            title={hasChildren ? (isCollapsed ? "Expand node" : "Collapse node") : undefined}
            aria-label={
              hasChildren ? (isCollapsed ? "Expand node" : "Collapse node") : undefined
            }
            disabled={!hasChildren}
            onClick={(event) => {
              event.stopPropagation();
              toggleCollapse(node.id);
            }}
          >
            {hasChildren ? (
              <Icon name={isCollapsed ? "chevronRight" : "chevronDown"} size={10} />
            ) : (
              <span className="h-[10px] w-[10px]" />
            )}
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1">
              <span className="break-words font-mono text-[11px] font-medium text-fg">
                {nodeTitle(node, activePlan.driver)}
              </span>
              <NodeBadges node={node} driver={activePlan.driver} />
              {isCollapsed && hasChildren ? (
                <span className="text-[9.5px] text-faint">
                  +{countDescendants(node)}
                </span>
              ) : null}
            </div>
            {activePlan.driver === "postgres" ? (
              <div className="mt-[1px] flex flex-wrap items-center gap-x-2 gap-y-0 text-[10px] text-muted">
                {rowsText ? <span>{rowsText}</span> : null}
                {timeText ? <span>{timeText}</span> : null}
                {pctText ? <span title="Share of root total time/cost">{pctText}</span> : null}
              </div>
            ) : null}
          </div>
        </div>
        {hasChildren && !isCollapsed ? (
          <div role="group">
            {node.children.map((child) => renderNode(child, depth + 1))}
          </div>
        ) : null}
      </div>
    );
  };

  const header = (
    <div className="flex h-7 shrink-0 items-center gap-2 overflow-hidden border-b border-border bg-panel px-2.5 text-[10.5px] text-muted">
      <span className="shrink-0 font-medium text-fg/90" title={activePlan.explainSql}>
        {activePlan.driver === "sqlite"
          ? "SQLite · EXPLAIN QUERY PLAN"
          : activePlan.analyzed
            ? "PostgreSQL · EXPLAIN ANALYZE"
            : "PostgreSQL · EXPLAIN (plan only)"}
      </span>
      {activePlan.parsed ? (
        <span>
          {nodeCount} {nodeCount === 1 ? "node" : "nodes"}
        </span>
      ) : (
        <Badge tone="warn">Raw output</Badge>
      )}
      {activePlan.canceled ? <Badge tone="warn">Canceled</Badge> : null}
      {activePlan.planningTimeMs !== null ? (
        <span title="Planning Time">planning {formatMs(activePlan.planningTimeMs)}</span>
      ) : null}
      {activePlan.executionTimeMs !== null ? (
        <span title="Execution Time">execution {formatMs(activePlan.executionTimeMs)}</span>
      ) : null}
      {activePlan.planningTimeMs === null &&
      activePlan.executionTimeMs === null &&
      activePlan.durationMs !== null ? (
        <span>{formatMs(activePlan.durationMs)}</span>
      ) : null}
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {activePlan.parsed && activePlan.roots.length > 0 ? (
          <>
            <button
              type="button"
              className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
              onClick={() => setCollapsed(new Set())}
            >
              Expand all
            </button>
            <button
              type="button"
              className="btn btn-ghost h-[19px] px-1.5 text-[10px]"
              onClick={() => setCollapsed(new Set(collapsibleIds))}
            >
              Collapse all
            </button>
          </>
        ) : null}
      </span>
    </div>
  );

  if (!activePlan.parsed || activePlan.roots.length === 0) {
    const message = activePlan.canceled
      ? "Explain was canceled before a plan was returned."
      : activePlan.parseError
        ? `Could not parse plan: ${activePlan.parseError}. Showing raw plan output.`
        : "Plan contained no nodes. Showing raw plan output.";
    return (
      <div className="flex h-full min-h-0 flex-col">
        {header}
        <div className="flex shrink-0 items-center gap-2 border-b border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11px] text-warn">
          <Icon name="alert" className="shrink-0" />
          <span className="min-w-0 break-words">{message}</span>
        </div>
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words bg-bg p-2.5 font-mono text-[11px] leading-[1.5] text-fg/90">
          {activePlan.rawText || "(empty plan output)"}
        </pre>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      <div className="flex min-h-0 flex-1">
        <div
          role="tree"
          aria-label="Execution plan tree"
          className="min-h-0 min-w-0 flex-1 overflow-auto py-1"
        >
          {activePlan.roots.map((root) => renderNode(root, 0))}
        </div>

        {selectedNode ? (
          <aside className="flex w-[330px] max-w-[48%] shrink-0 flex-col border-l border-border bg-panel">
            <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-2.5">
              <span className="text-[11px] font-semibold text-fg/90">Node inspector</span>
              <span className="truncate font-mono text-[9.5px] text-faint">
                {selectedNode.nodeType}
              </span>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-auto p-2.5">
              <div>
                <div className="break-words font-mono text-[11.5px] font-semibold text-fg">
                  {nodeTitle(selectedNode, activePlan.driver)}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  <NodeBadges node={selectedNode} driver={activePlan.driver} />
                </div>
              </div>

              <DetailSection title="Details">
                <div className="space-y-1">
                  <DetailRow label="Node type" value={selectedNode.nodeType} />
                  {selectedNode.relationName ? (
                    <DetailRow label="Relation" value={selectedNode.relationName} />
                  ) : null}
                  {selectedNode.alias && selectedNode.alias !== selectedNode.relationName ? (
                    <DetailRow label="Alias" value={selectedNode.alias} />
                  ) : null}
                  {selectedNode.indexName ? (
                    <DetailRow label="Index" value={selectedNode.indexName} />
                  ) : null}
                  {selectedNode.detail ? (
                    <DetailRow label="Detail" value={selectedNode.detail} />
                  ) : null}
                </div>
              </DetailSection>

              {activePlan.driver === "postgres" ? (
                <>
                  <DetailSection title="Cost & timing">
                    <div className="space-y-1">
                      {selectedNode.startupCost !== null ? (
                        <DetailRow
                          label="Startup cost"
                          value={formatCount(selectedNode.startupCost)}
                        />
                      ) : null}
                      {selectedNode.totalCost !== null ? (
                        <DetailRow
                          label="Total cost"
                          value={formatCount(selectedNode.totalCost)}
                        />
                      ) : null}
                      {selectedNode.planRows !== null ? (
                        <DetailRow
                          label="Plan rows"
                          value={formatCount(selectedNode.planRows)}
                        />
                      ) : null}
                      {selectedNode.actualRows !== null ? (
                        <DetailRow
                          label="Actual rows"
                          value={formatCount(selectedNode.actualRows)}
                        />
                      ) : null}
                      {selectedNode.actualTotalTime !== null ? (
                        <DetailRow
                          label="Actual time"
                          value={`${formatMs(selectedNode.actualTotalTime)} / loop`}
                        />
                      ) : null}
                      {selectedNode.loops !== null ? (
                        <DetailRow
                          label="Loops"
                          value={formatCount(selectedNode.loops)}
                        />
                      ) : null}
                      {selectedNode.selfTimeMs !== null ? (
                        <DetailRow
                          label="Self time"
                          value={
                            selectedNode.selfTimePct !== null
                              ? `${formatMs(selectedNode.selfTimeMs)} (${formatPct(selectedNode.selfTimePct)})`
                              : formatMs(selectedNode.selfTimeMs)
                          }
                        />
                      ) : null}
                      {selectedNode.totalTimePct !== null ? (
                        <DetailRow
                          label="% root total time"
                          value={formatPct(selectedNode.totalTimePct)}
                        />
                      ) : null}
                      {selectedNode.selfTimePct !== null ? (
                        <DetailRow
                          label="% root self time"
                          value={formatPct(selectedNode.selfTimePct)}
                        />
                      ) : null}
                      {selectedNode.selfCostPct !== null ? (
                        <DetailRow
                          label="% root self cost"
                          value={formatPct(selectedNode.selfCostPct)}
                        />
                      ) : null}
                      {selectedNode.rowEstimateRatio !== null ? (
                        <DetailRow
                          label="Row estimate"
                          value={
                            selectedNode.rowMismatch
                              ? `${formatRatio(selectedNode.rowEstimateRatio)} off`
                              : `${formatRatio(selectedNode.rowEstimateRatio)} ratio`
                          }
                        />
                      ) : null}
                    </div>
                  </DetailSection>

                  <DetailSection title="Buffers">
                    {selectedNode.sharedHitBlocks !== null ||
                    selectedNode.sharedReadBlocks !== null ? (
                      <div className="space-y-1">
                        <DetailRow
                          label="Shared hit blocks"
                          value={
                            selectedNode.sharedHitBlocks !== null
                              ? formatCount(selectedNode.sharedHitBlocks)
                              : "—"
                          }
                        />
                        <DetailRow
                          label="Shared read blocks"
                          value={
                            selectedNode.sharedReadBlocks !== null
                              ? formatCount(selectedNode.sharedReadBlocks)
                              : "—"
                          }
                        />
                      </div>
                    ) : (
                      <div className="text-[10.5px] text-faint">
                        No buffer counters reported. Run with BUFFERS to include them.
                      </div>
                    )}
                  </DetailSection>
                </>
              ) : null}

              {activePlan.driver === "postgres" ? (
                <DetailSection title="Filter conditions">
                  <div className="space-y-1">
                    {selectedNode.filter ? (
                      <pre className="whitespace-pre-wrap break-words rounded-[4px] border border-border bg-bg/60 p-1.5 font-mono text-[10px] leading-[1.45] text-fg/90">
                        {selectedNode.filter}
                      </pre>
                    ) : null}
                    {EXTRA_CONDITION_KEYS.map((key) => {
                      const value = rawString(selectedNode.raw, key);
                      if (!value) return null;
                      return (
                        <div key={key}>
                          <div className="text-[9.5px] text-muted">{key}</div>
                          <pre className="whitespace-pre-wrap break-words rounded-[4px] border border-border bg-bg/60 p-1.5 font-mono text-[10px] leading-[1.45] text-fg/90">
                            {value}
                          </pre>
                        </div>
                      );
                    })}
                    {!selectedNode.filter &&
                    EXTRA_CONDITION_KEYS.every(
                      (key) => rawString(selectedNode.raw, key) === null,
                    ) ? (
                      <div className="text-[10.5px] text-faint">
                        No filter conditions on this node.
                      </div>
                    ) : null}
                  </div>
                </DetailSection>
              ) : null}

              <DetailSection title="Raw JSON">
                <details className="rounded-[4px] border border-border bg-bg/50">
                  <summary className="cursor-pointer select-none px-2 py-1 text-[10px] text-muted hover:text-fg">
                    Node plan data
                  </summary>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all border-t border-border p-2 font-mono text-[10px] leading-[1.45] text-fg/85">
                    {renderRawJson(selectedNode.raw)}
                  </pre>
                </details>
              </DetailSection>

              {activePlan.driver === "sqlite" && rawNumber(selectedNode.raw, "id") !== null ? (
                <div className="text-[10px] text-faint">
                  SQLite query plan node id {String(selectedNode.raw.id)}
                  {rawNumber(selectedNode.raw, "parent") !== null
                    ? ` · parent ${String(selectedNode.raw.parent)}`
                    : ""}
                </div>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

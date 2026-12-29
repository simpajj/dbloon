import { useEffect, useMemo, useState } from "react";
import type { AppError, CellValue, DbDriver } from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { executeBatchUpdate } from "../../api/update";
import { useQueriesStore } from "../../stores/queries";
import type { StagedEdit } from "../../types/ui";
import { formatCellValue } from "../../utils/cell";
import { buildUpdatePlan } from "../../utils/edits";
import type { EditabilityTarget } from "../../utils/editability";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";

function previewParameterValue(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "NULL";
    case "bool":
      return cell.value ? "true (bool)" : "false (bool)";
    case "i64":
      return `${cell.value} (i64)`;
    case "f64":
      return `${formatCellValue(cell)} (f64)`;
    case "text":
      return `${JSON.stringify(cell.value)} (text)`;
    case "json":
      return `${cell.value} (json)`;
    case "bytes":
      return `${cell.value} (base64)`;
  }
}

type CommitReviewModalProps = {
  tabId: string;
  connectionId: string;
  databaseName: string | null;
  target: EditabilityTarget;
  edits: Record<string, StagedEdit>;
  rows: CellValue[][];
  driver: DbDriver;
  onClose: () => void;
};

export function CommitReviewModal({
  tabId,
  connectionId,
  databaseName,
  target,
  edits,
  rows,
  driver,
  onClose,
}: CommitReviewModalProps) {
  const planResult = useMemo(
    () => buildUpdatePlan(connectionId, target, edits, rows, driver, databaseName),
    [connectionId, databaseName, target, edits, rows, driver],
  );
  const plan = planResult.ok ? planResult.plan : null;
  const [reviewed, setReviewed] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<AppError | null>(null);

  useEffect(() => {
    setReviewed(false);
    setCommitError(null);
  }, [edits]);

  const handleCommit = async () => {
    if (!plan || !reviewed || committing) return;
    setCommitting(true);
    setCommitError(null);
    try {
      await executeBatchUpdate(plan.request);
      setCommitting(false);
      useQueriesStore.getState().applyCommittedEdits(tabId);
    } catch (error) {
      setCommitError(normalizeAppError(error));
      setCommitting(false);
    }
  };

  const targetLabel =
    target.schema !== null ? `${target.schema}.${target.table}` : target.table;
  const rowCount = plan?.request.rows.length ?? 0;

  return (
    <Modal
      title="Review & Commit Changes"
      onClose={onClose}
      widthClass="w-[680px]"
      footer={
        <>
          <button
            type="button"
            className="btn"
            onClick={onClose}
            disabled={committing}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!plan || !reviewed || committing}
            title={
              !reviewed
                ? "Review the generated SQL and check the confirmation box first"
                : "Execute all UPDATE statements in one transaction (⌘S)"
            }
            onClick={() => void handleCommit()}
          >
            {committing ? <Spinner className="border-white/40 border-t-white" /> : null}
            {committing
              ? "Committing…"
              : `Commit ${plan?.assignmentCount ?? 0} ${(plan?.assignmentCount ?? 0) === 1 ? "change" : "changes"}`}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-[11px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-muted">
          <span className="rounded-[3px] border border-border bg-bg/60 px-1.5 py-[1px] font-mono text-fg/90">
            {targetLabel}
          </span>
          <span>
            {rowCount} {rowCount === 1 ? "UPDATE statement" : "UPDATE statements"} ·{" "}
            {plan?.assignmentCount ?? 0} staged{" "}
            {(plan?.assignmentCount ?? 0) === 1 ? "cell" : "cells"}
          </span>
          <span className="text-faint">· driver: {driver}</span>
        </div>

        {!reviewed ? (
          <div className="flex items-start gap-2 rounded-[5px] border border-warn/45 bg-warn/10 px-2.5 py-2 text-[11px] text-warn">
            <Icon name="alert" size={12} className="mt-0.5 shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold">Review required before committing</div>
              <div className="mt-0.5 text-fg/80">
                Nothing has been written to the database yet. Inspect every generated
                UPDATE statement and bound parameter below; user values are never
                interpolated into SQL. All statements execute in one transaction and roll
                back if any UPDATE does not affect exactly 1 row.
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-[5px] border border-border bg-bg/50 px-2.5 py-1.5 text-[10.5px] text-muted">
            <Icon name="check" size={11} className="mt-0.5 shrink-0 text-success" />
            <span>
              Statements run in a single transaction. Any SQL error or 0 / &gt;1 affected
              row rolls the entire batch back.
            </span>
          </div>
        )}

        {!planResult.ok ? (
          <div className="rounded-[5px] border border-danger/40 bg-danger/10 px-2.5 py-2 text-danger">
            {planResult.reason}
          </div>
        ) : (
          <div className="space-y-2">
            {planResult.plan.statements.map((statement, statementIndex) => (
              <div
                key={`${statement.rowIndex}-${statementIndex}`}
                className="rounded-[5px] border border-border bg-bg/55 p-2"
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-muted">
                  <span>
                    Statement {statementIndex + 1} · result row {statement.rowIndex + 1}
                  </span>
                  <span className="text-faint">
                    {statement.params.length} bound{" "}
                    {statement.params.length === 1 ? "parameter" : "parameters"}
                  </span>
                </div>
                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] leading-[1.5] text-fg">
                  {statement.sql}
                </pre>
                <div className="mt-1.5 space-y-0.5 border-t border-border/60 pt-1.5 font-mono text-[10px]">
                  {statement.params.map((parameter, parameterIndex) => (
                    <div
                      key={`${parameter.placeholder}-${parameterIndex}`}
                      className="flex min-w-0 items-start gap-2"
                    >
                      <span className="w-8 shrink-0 text-accent">
                        {parameter.placeholder}
                      </span>
                      <span
                        className="w-28 shrink-0 truncate text-muted"
                        title={parameter.column}
                      >
                        {parameter.column}
                      </span>
                      <span className="w-6 shrink-0 text-[9px] uppercase text-faint">
                        {parameter.role === "pk" ? "pk" : "set"}
                      </span>
                      <span className="min-w-0 break-all text-fg/90">
                        {previewParameterValue(parameter.value)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}

        <label className="flex items-start gap-2 rounded-[5px] border border-border bg-panel2 px-2.5 py-2 text-[11px]">
          <input
            type="checkbox"
            className="mt-[2px]"
            checked={reviewed}
            disabled={!plan || committing}
            onChange={(event) => setReviewed(event.target.checked)}
          />
          <span>
            I reviewed the generated UPDATE statements and bound parameters and want to
            commit these changes to the database.
          </span>
        </label>

        {commitError ? (
          <div className="rounded-[5px] border border-danger/45 bg-danger/10 px-2.5 py-2 text-danger">
            <div className="flex items-start gap-1.5">
              <Icon name="alert" size={12} className="mt-0.5 shrink-0" />
              <div className="min-w-0">
                <div className="break-words font-semibold">{commitError.message}</div>
                {commitError.detail ? (
                  <div className="mt-0.5 break-words text-[10.5px] opacity-90">
                    {commitError.detail}
                  </div>
                ) : null}
                {commitError.hint ? (
                  <div className="mt-0.5 break-words text-[10.5px] opacity-85">
                    Hint: {commitError.hint}
                  </div>
                ) : null}
                {commitError.sqlState ? (
                  <div className="mt-0.5 font-mono text-[10px] opacity-80">
                    SQLSTATE {commitError.sqlState}
                  </div>
                ) : null}
                {commitError.nativeCode !== null ? (
                  <div className="mt-0.5 font-mono text-[10px] opacity-80">
                    Native code {commitError.nativeCode}
                  </div>
                ) : null}
                <div className="mt-1 text-[10px] text-fg/75">
                  No changes were left partially applied; staged edits are preserved so
                  you can fix or discard them.
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

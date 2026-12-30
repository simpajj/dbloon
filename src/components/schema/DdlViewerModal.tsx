import { useEffect, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { syntaxHighlighting } from "@codemirror/language";
import { PostgreSQL, SQLite, sql } from "@codemirror/lang-sql";
import type { AppError, ConnectionId, DbDriver } from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { getDdl } from "../../stores/schemaTree";
import { useQueriesStore } from "../../stores/queries";
import type { SchemaTreeNode } from "../../types/ui";
import { copyTextToClipboard } from "../../utils/clipboard";
import { Icon } from "../common/Icons";
import { Modal } from "../common/Modal";
import { Spinner } from "../common/Spinner";
import { ErrorBanner } from "../results/ErrorBanner";
import {
  sqlEditorTheme,
  sqlHighlightStyle,
} from "../editor/sqlEditorTheme";

export function DdlViewerModal({
  connectionId,
  databaseName = null,
  driver,
  node,
  onClose,
}: {
  connectionId: ConnectionId;
  databaseName?: string | null;
  driver: DbDriver;
  node: SchemaTreeNode;
  onClose: () => void;
}) {
  const editorParentRef = useRef<HTMLDivElement>(null);
  const [ddl, setDdl] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
    "idle",
  );

  useEffect(() => {
    let cancelled = false;
    setLoadState("loading");
    setLoadError(null);
    setDdl(null);
    setCopyState("idle");
    getDdl(connectionId, node.id, databaseName)
      .then((result) => {
        if (cancelled) return;
        setDdl(result);
        setLoadState("loaded");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(normalizeAppError(error));
        setLoadState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, databaseName, node.id, reloadKey]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 1600);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  useEffect(() => {
    if (!ddl) return;
    const parent = editorParentRef.current;
    if (!parent) return;
    const state = EditorState.create({
      doc: ddl,
      extensions: [
        basicSetup,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        sqlEditorTheme(),
        EditorView.lineWrapping,
        sql({
          dialect: driver === "sqlite" ? SQLite : PostgreSQL,
          upperCaseKeywords: true,
        }),
        syntaxHighlighting(sqlHighlightStyle),
        EditorView.contentAttributes.of({
          "aria-label": "DDL",
          spellcheck: "false",
        }),
      ],
    });
    const view = new EditorView({ state, parent });
    return () => view.destroy();
  }, [ddl, driver]);

  const handleCopy = async () => {
    if (!ddl) return;
    try {
      await copyTextToClipboard(ddl);
      setCopyState("copied");
    } catch {
      setCopyState("error");
    }
  };

  const handleOpenInNewTab = () => {
    if (!ddl) return;
    useQueriesStore.getState().createTab(connectionId, ddl, {
      databaseName,
      customTitle: `${node.name} DDL`,
    });
    onClose();
  };

  return (
    <Modal
      title={`View DDL — ${node.name}`}
      widthClass="w-[760px]"
      onClose={onClose}
      footer={
        <>
          {copyState === "copied" ? (
            <span className="mr-auto flex items-center gap-1 text-[10px] text-success">
              <Icon name="check" size={10} />
              Copied to clipboard
            </span>
          ) : copyState === "error" ? (
            <span className="mr-auto text-[10px] text-danger">
              Could not copy DDL to the clipboard
            </span>
          ) : null}
          <button
            type="button"
            className="btn"
            disabled={!ddl}
            onClick={() => void handleCopy()}
          >
            <Icon name={copyState === "copied" ? "check" : "copy"} size={10} />
            {copyState === "copied" ? "Copied" : "Copy SQL"}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!ddl}
            onClick={handleOpenInNewTab}
          >
            <Icon name="arrowUpRight" size={10} />
            Open in New Tab
          </button>
        </>
      }
    >
      {loadState === "loading" ? (
        <div className="flex items-center gap-2 py-8 text-[11px] text-muted">
          <Spinner /> Loading DDL for {node.name}…
        </div>
      ) : loadState === "error" && loadError ? (
        <div className="space-y-2">
          <div className="overflow-hidden rounded-[5px] border border-danger/40">
            <ErrorBanner error={loadError} />
          </div>
          <button
            type="button"
            className="btn"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            <Icon name="refresh" size={10} />
            Retry
          </button>
        </div>
      ) : (
        <div
          ref={editorParentRef}
          className="overflow-hidden rounded-[5px] border border-border bg-bg"
          style={{ height: "min(420px, 60vh)" }}
        />
      )}
    </Modal>
  );
}

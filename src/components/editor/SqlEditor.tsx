import { useEffect, useMemo, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { PostgreSQL, SQLite, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";
import type { DbDriver } from "../../bindings";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { useConnectionsStore } from "../../stores/connections";
import { useDatabases } from "../../hooks/useDatabases";
import {
  buildAutocompleteSchema,
  getSchemaTree,
  useSchemaTreeStore,
  type AutocompleteSchema,
} from "../../stores/schemaTree";
import type { QueryTab } from "../../types/ui";
import {
  createActionGate,
  FORMAT_REQUEST_EVENT,
  RUN_REQUEST_EVENT,
} from "../../utils/appActions";
import {
  connectionEnvironment,
  environmentPresentation,
  isAlertEnvironment,
} from "../../utils/environment";
import { EXPLAIN_REQUEST_EVENT } from "../../utils/explain";
import { formatSql } from "../../utils/formatSql";
import { isConnectionReadOnly } from "../../utils/readOnlyGuard";
import { extractStatement } from "../../utils/sql";
import { tabConnectionBadge } from "../../utils/tabs";

const highlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: tags.operator, color: "var(--syntax-operator)" },
  { tag: [tags.typeName, tags.className], color: "var(--syntax-type)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syntax-property)" },
  { tag: tags.variableName, color: "var(--syntax-variable)" },
  { tag: tags.invalid, color: "var(--danger)" },
]);

function editorTheme() {
  return EditorView.theme({
    "&": {
      backgroundColor: "var(--bg)",
      color: "var(--fg)",
      height: "100%",
    },
    ".cm-scroller": {
      fontFamily: "var(--font-mono)",
      fontSize: "12px",
      lineHeight: "1.55",
    },
    ".cm-content": {
      caretColor: "var(--fg)",
      padding: "6px 0",
    },
    ".cm-gutters": {
      backgroundColor: "var(--panel)",
      color: "var(--faint)",
      borderRight: "1px solid var(--border)",
    },
    ".cm-activeLine": {
      backgroundColor: "var(--hover)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--hover)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--fg)",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "var(--selection)",
    },
    ".cm-matchingBracket": {
      backgroundColor: "var(--selection)",
      outline: "1px solid var(--selection-border)",
    },
  });
}

function buildLanguageExtension(driver: DbDriver, schema: AutocompleteSchema) {
  return sql({
    dialect: driver === "sqlite" ? SQLite : PostgreSQL,
    schema: schema as unknown as SQLNamespace,
    upperCaseKeywords: true,
  });
}

export function SqlEditor({
  tab,
  onExecute,
  onExplain,
  onExplainAnalyzeChange,
  onCancel,
  onSqlChange,
  onDatabaseChange,
  onSaveToWorkbook,
  onSaveWorkbook,
}: {
  tab: QueryTab;
  onExecute: (sql: string) => void;
  onExplain: (sql: string) => void;
  onExplainAnalyzeChange: (analyze: boolean) => void;
  onCancel: () => void;
  onSqlChange: (sql: string) => void;
  onDatabaseChange: (databaseName: string) => void;
  onSaveToWorkbook: () => void;
  onSaveWorkbook: () => void;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment()).current;
  const onExecuteRef = useRef(onExecute);
  const onExplainRef = useRef(onExplain);
  const onSqlChangeRef = useRef(onSqlChange);
  const runningRef = useRef(tab.running);
  const requestGate = useRef(createActionGate()).current;
  const [formatError, setFormatError] = useState<string | null>(null);
  onExecuteRef.current = onExecute;
  onExplainRef.current = onExplain;
  onSqlChangeRef.current = onSqlChange;
  runningRef.current = tab.running;

  const connectionId = tab.connectionId;
  const connectionConfig = useConnectionsStore((state) =>
    connectionId
      ? state.configs.find((config) => config.id === connectionId)
      : undefined,
  );
  const driver: DbDriver = connectionConfig?.driver ?? "postgres";
  const driverRef = useRef(driver);
  driverRef.current = driver;
  const connected = useConnectionsStore((state) =>
    connectionId ? !!state.sessions[connectionId] : false,
  );
  const readOnly = useConnectionsStore((state) => {
    if (!connectionId) return false;
    const config = state.configs.find((item) => item.id === connectionId);
    return isConnectionReadOnly(config, state.sessions[connectionId]);
  });
  const connectionBadge = tabConnectionBadge(
    connectionId,
    connectionConfig?.name ?? null,
    connected,
  );
  const connectionName = connectionBadge.label;
  const environment = connectionEnvironment(connectionConfig);
  const environmentView = environmentPresentation(environment);
  const alertEnvironment = isAlertEnvironment(environment);
  const effectiveDatabase =
    driver === "sqlite"
      ? "main"
      : (tab.databaseName ??
        (connectionConfig?.driver === "postgres"
          ? connectionConfig.database
          : null));
  const {
    databases,
    loading: databasesLoading,
    error: databasesError,
  } = useDatabases({
    connectionId,
    driver,
    connected,
    effectiveDatabase,
  });
  const workbookLinked = !!(tab.workbookId && tab.workbookQueryId);
  const workbookDirty =
    workbookLinked &&
    (tab.workbookSavedSql === null || tab.workbookSavedSql !== tab.sql);
  const schemaTree = useSchemaTreeStore((state) =>
    connectionId
      ? getSchemaTree(state, connectionId, effectiveDatabase)
      : undefined,
  );
  const loadRoots = useSchemaTreeStore((state) => state.loadRoots);
  useEffect(() => {
    if (!connectionId || !connected || !effectiveDatabase) return;
    if (!schemaTree || schemaTree.rootsState === "idle") {
      void loadRoots(connectionId, effectiveDatabase);
    }
  }, [connectionId, connected, effectiveDatabase, schemaTree, loadRoots]);
  const autocompleteSchema = useMemo(() => buildAutocompleteSchema(schemaTree), [schemaTree]);
  const languageExtension = useMemo(
    () => buildLanguageExtension(driver, autocompleteSchema),
    [driver, autocompleteSchema],
  );
  const languageExtensionRef = useRef(languageExtension);
  languageExtensionRef.current = languageExtension;

  const extractFromView = (view: EditorView): string => {
    const selection = view.state.selection.main;
    const statement = extractStatement(
      view.state.doc.toString(),
      selection.head,
      selection.empty ? null : { from: selection.from, to: selection.to },
    );
    return statement ?? "";
  };

  const runFromView = (view: EditorView) => {
    onExecuteRef.current(extractFromView(view));
  };

  const runExplainFromView = (view: EditorView) => {
    onExplainRef.current(extractFromView(view));
  };

  const formatFromView = (view: EditorView) => {
    const selection = view.state.selection.main;
    const hasSelection = !selection.empty;
    const from = hasSelection ? selection.from : 0;
    const to = hasSelection ? selection.to : view.state.doc.length;
    const source = view.state.doc.sliceString(from, to);
    if (source.trim().length === 0) return;
    const result = formatSql(source, driverRef.current);
    if (result.error !== null) {
      setFormatError(result.error);
      return;
    }
    setFormatError(null);
    if (result.sql === source) return;
    view.dispatch({
      changes: { from, to, insert: result.sql },
      ...(hasSelection
        ? { selection: EditorSelection.range(from, from + result.sql.length) }
        : {}),
    });
  };

  useEffect(() => {
    const handleRunRequest = () => {
      if (runningRef.current) return;
      if (!requestGate.allow("run-query")) return;
      const view = viewRef.current;
      if (!view) return;
      runFromView(view);
    };
    const handleExplainRequest = () => {
      if (runningRef.current) return;
      if (!requestGate.allow("explain-query")) return;
      const view = viewRef.current;
      if (!view) return;
      runExplainFromView(view);
    };
    const handleFormatRequest = () => {
      if (!requestGate.allow("format-sql")) return;
      const view = viewRef.current;
      if (!view) return;
      formatFromView(view);
    };
    window.addEventListener(RUN_REQUEST_EVENT, handleRunRequest);
    window.addEventListener(EXPLAIN_REQUEST_EVENT, handleExplainRequest);
    window.addEventListener(FORMAT_REQUEST_EVENT, handleFormatRequest);
    return () => {
      window.removeEventListener(RUN_REQUEST_EVENT, handleRunRequest);
      window.removeEventListener(EXPLAIN_REQUEST_EVENT, handleExplainRequest);
      window.removeEventListener(FORMAT_REQUEST_EVENT, handleFormatRequest);
    };
    // The editor instance is mounted once per tab; callbacks are read via refs.
  }, []);

  useEffect(() => {
    if (!formatError) return;
    const timer = window.setTimeout(() => setFormatError(null), 6000);
    return () => window.clearTimeout(timer);
  }, [formatError]);

  useEffect(() => {
    const parent = parentRef.current;
    if (!parent) return;

    const runKeymap = Prec.high(
      keymap.of([
        {
          key: "Mod-Enter",
          run: (view) => {
            if (requestGate.allow("run-query")) {
              runFromView(view);
            }
            return true;
          },
        },
        {
          key: "Shift-Mod-f",
          run: (view) => {
            if (requestGate.allow("format-sql")) {
              formatFromView(view);
            }
            return true;
          },
        },
      ]),
    );

    const state = EditorState.create({
      doc: tab.sql,
      extensions: [
        basicSetup,
        editorTheme(),
        EditorView.lineWrapping,
        placeholder("Write SQL here…  ⌘↵ runs the selection or statement at the cursor"),
        EditorView.contentAttributes.of({ "aria-label": "SQL editor", spellcheck: "false" }),
        runKeymap,
        languageCompartment.of(languageExtensionRef.current),
        syntaxHighlighting(highlightStyle),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onSqlChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;
    view.focus();
    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // Editor instance is created once per mounted tab; callbacks are read via refs.
  }, []);

  // Keep the editor document in sync when the tab SQL changes externally.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== tab.sql) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: tab.sql },
      });
    }
  }, [tab.sql]);

  // Refresh SQL dialect + schema-based completion when schema/driver changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.reconfigure(languageExtension),
    });
  }, [languageExtension, languageCompartment]);

  const handleRunClick = () => {
    const view = viewRef.current;
    if (!view) {
      onExecute(tab.sql);
      return;
    }
    runFromView(view);
  };

  const handleExplainClick = () => {
    const view = viewRef.current;
    if (!view) {
      onExplain(tab.sql);
      return;
    }
    runExplainFromView(view);
  };

  const handleFormatClick = () => {
    const view = viewRef.current;
    if (view) {
      formatFromView(view);
      return;
    }
    const result = formatSql(tab.sql, driver);
    if (result.error !== null) {
      setFormatError(result.error);
      return;
    }
    setFormatError(null);
    if (result.sql !== tab.sql) {
      onSqlChange(result.sql);
    }
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        className={`@container flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-panel px-2 ${
          alertEnvironment ? environmentView.toolbarTopBorderClass : ""
        }`}
      >
        <button
          type="button"
          className="btn btn-primary"
          title="Execute selected SQL or statement at cursor (⌘↵)"
          onClick={handleRunClick}
          disabled={tab.running}
        >
          {tab.running ? <Spinner className="border-white/40 border-t-white" /> : <Icon name="play" size={10} />}
          Run
        </button>
        {tab.running ? (
          <button
            type="button"
            className="btn"
            title="Cancel running query (⌘.)"
            onClick={onCancel}
            disabled={tab.canceling}
          >
            {tab.canceling ? <Spinner /> : <Icon name="stop" size={10} />}
            {tab.canceling ? "Canceling…" : "Cancel"}
          </button>
        ) : null}
        <button
          type="button"
          className="btn"
          title="Explain selected SQL or statement at cursor (⌘⇧E)"
          onClick={handleExplainClick}
          disabled={tab.running}
        >
          <Icon name="explain" size={11} />
          Explain
        </button>
        <button
          type="button"
          className="btn"
          title="Format selection or entire SQL (⌘⇧F)"
          onClick={handleFormatClick}
        >
          <Icon name="format" size={11} />
          Format
        </button>
        {driver === "postgres" ? (
          <label
            className="flex h-[22px] cursor-pointer select-none items-center gap-1 rounded-[5px] px-1 text-[10px] text-muted hover:bg-[var(--hover)] hover:text-fg"
            title={
              tab.explainAnalyze
                ? "ANALYZE executes the statement (including writes). Uncheck to inspect a plan without executing it."
                : "Plan-only EXPLAIN (FORMAT JSON) — the statement is not executed."
            }
          >
            <input
              type="checkbox"
              className="h-3 w-3 accent-[var(--accent)]"
              checked={tab.explainAnalyze}
              disabled={tab.running}
              onChange={(event) => onExplainAnalyzeChange(event.target.checked)}
            />
            <span className={tab.explainAnalyze ? "text-fg/80" : undefined}>ANALYZE</span>
          </label>
        ) : null}
        <label
          className="ml-1 flex items-center gap-1 text-[10px] text-faint"
          title={
            databasesError
              ? `Could not load databases: ${databasesError.message}`
              : "Database for this tab"
          }
        >
          <span>DB</span>
          <select
            aria-label="Database"
            className="input h-[22px] w-auto max-w-[150px] py-0 text-[10px]"
            value={effectiveDatabase ?? ""}
            disabled={
              driver === "sqlite" ||
              !connectionId ||
              !connected ||
              (databasesLoading && databases.length === 0)
            }
            onChange={(event) => onDatabaseChange(event.target.value)}
          >
            {effectiveDatabase === null ? (
              <option value="">Default</option>
            ) : null}
            {databases.map((database) => (
              <option key={database} value={database}>
                {database}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn h-[22px] px-1.5 text-[10px]"
          title="Save this tab's SQL to a workbook (linked queries save with ⌘S)"
          onClick={onSaveToWorkbook}
        >
          Save to Workbook…
        </button>
        {workbookLinked ? (
          <button
            type="button"
            className="btn h-[22px] px-1.5 text-[10px]"
            title={
              workbookDirty
                ? "Save changes to the linked workbook query (⌘S)"
                : "Saved in workbook — save again (⌘S)"
            }
            onClick={onSaveWorkbook}
          >
            <span
              className={`inline-block h-1.5 w-1.5 rounded-full ${
                workbookDirty ? "bg-warn" : "bg-success"
              }`}
            />
            {workbookDirty ? "Unsaved" : "Saved"}
          </button>
        ) : null}
        <span className="ml-1 hidden min-w-0 truncate text-[10px] text-faint @5xl:block">
          ⌘↵ run · ⌘⇧E explain · ⌘⇧F format · ⌘. cancel · ⌘S save · ⌘K switch · ⌘T new tab
        </span>
        <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5">
          {alertEnvironment ? (
            <span
              className={`flex shrink-0 items-center rounded-[3px] border px-1.5 py-[0.5px] text-[8.5px] font-semibold uppercase tracking-[0.06em] ${environmentView.pillClass}`}
              title={`Connected to a ${environmentView.label.toLowerCase()} environment`}
            >
              {environmentView.shortLabel ?? environmentView.label}
            </span>
          ) : null}
          {readOnly ? (
            <span
              className="flex shrink-0 items-center gap-1 rounded-[3px] border border-border bg-panel2 px-1.5 py-[0.5px] text-[8.5px] font-semibold uppercase tracking-[0.06em] text-muted"
              title="Read-only guardrail is enabled: inline edits are disabled and mutating SQL requires confirmation"
            >
              <Icon name="lock" size={8} />
              Read-only
            </span>
          ) : null}
          <span
            className={`flex min-w-0 items-center gap-1.5 text-[10px] ${
              connectionBadge.disconnected ? "text-warn" : "text-muted"
            }`}
            title={
              connectionBadge.disconnected
                ? `${connectionName} (disconnected — right-click the tab to reassign)`
                : connectionName
            }
          >
            <span
              className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                connectionBadge.disconnected
                  ? "bg-warn"
                  : connected
                    ? "bg-success"
                    : "bg-faint"
              }`}
            />
            <span className="max-w-[140px] truncate">{connectionName}</span>
          </span>
        </div>
      </div>
      {formatError ? (
        <div className="pointer-events-none absolute inset-x-2 top-10 z-30 flex justify-end">
          <div
            role="alert"
            className="pointer-events-auto flex max-w-[420px] items-start gap-2 rounded-[6px] border border-danger/45 bg-panel px-2.5 py-1.5 text-[10.5px] text-danger shadow-[var(--shadow)]"
          >
            <Icon name="alert" size={11} className="mt-[1px] shrink-0" />
            <span className="min-w-0 flex-1 break-words">{formatError}</span>
            <button
              type="button"
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] text-faint hover:bg-[var(--active)] hover:text-fg"
              title="Dismiss formatting error"
              aria-label="Dismiss formatting error"
              onClick={() => setFormatError(null)}
            >
              <Icon name="x" size={9} />
            </button>
          </div>
        </div>
      ) : null}
      <div ref={parentRef} className="min-h-0 flex-1 overflow-hidden" />
    </div>
  );
}

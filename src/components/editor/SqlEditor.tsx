import { useEffect, useMemo, useRef } from "react";
import { basicSetup } from "codemirror";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { PostgreSQL, SQLite, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";
import type { DbDriver } from "../../bindings";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { useConnectionsStore } from "../../stores/connections";
import {
  buildAutocompleteSchema,
  useSchemaTreeStore,
  type AutocompleteSchema,
} from "../../stores/schemaTree";
import type { QueryTab } from "../../types/ui";
import { extractStatement } from "../../utils/sql";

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
  onCancel,
  onSqlChange,
}: {
  tab: QueryTab;
  onExecute: (sql: string) => void;
  onCancel: () => void;
  onSqlChange: (sql: string) => void;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment()).current;
  const onExecuteRef = useRef(onExecute);
  const onSqlChangeRef = useRef(onSqlChange);
  onExecuteRef.current = onExecute;
  onSqlChangeRef.current = onSqlChange;

  const connectionId = tab.connectionId;
  const driver: DbDriver = useConnectionsStore((state) => {
    if (!connectionId) return "postgres";
    return state.configs.find((config) => config.id === connectionId)?.driver ?? "postgres";
  });
  const connected = useConnectionsStore((state) =>
    connectionId ? !!state.sessions[connectionId] : false,
  );
  const connectionName = useConnectionsStore((state) => {
    if (!connectionId) return "No connection";
    return state.configs.find((config) => config.id === connectionId)?.name || "Untitled";
  });
  const schemaTree = useSchemaTreeStore((state) =>
    connectionId ? state.trees[connectionId] : undefined,
  );
  const autocompleteSchema = useMemo(() => buildAutocompleteSchema(schemaTree), [schemaTree]);
  const languageExtension = useMemo(
    () => buildLanguageExtension(driver, autocompleteSchema),
    [driver, autocompleteSchema],
  );
  const languageExtensionRef = useRef(languageExtension);
  languageExtensionRef.current = languageExtension;

  const runFromView = (view: EditorView) => {
    const selection = view.state.selection.main;
    const statement = extractStatement(
      view.state.doc.toString(),
      selection.head,
      selection.empty ? null : { from: selection.from, to: selection.to },
    );
    onExecuteRef.current(statement ?? "");
  };

  useEffect(() => {
    const parent = parentRef.current;
    if (!parent) return;

    const runKeymap = Prec.high(
      keymap.of([
        {
          key: "Mod-Enter",
          run: (view) => {
            runFromView(view);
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-panel px-2">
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
        <span className="ml-1 hidden truncate text-[10px] text-faint lg:inline">
          ⌘↵ run · ⌘. cancel · ⌘T new tab · ⌘W close
        </span>
        <span
          className="ml-auto flex min-w-0 items-center gap-1.5 text-[10px] text-muted"
          title={connectionName}
        >
          <span
            className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
              connected ? "bg-success" : "bg-faint"
            }`}
          />
          <span className="max-w-[160px] truncate">{connectionName}</span>
        </span>
      </div>
      <div ref={parentRef} className="min-h-0 flex-1 overflow-hidden" />
    </div>
  );
}

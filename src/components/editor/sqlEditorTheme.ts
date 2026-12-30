import { HighlightStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export const sqlHighlightStyle = HighlightStyle.define([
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

export function sqlEditorTheme() {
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

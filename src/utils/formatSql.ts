import { format, type FormatOptionsWithLanguage } from "sql-formatter";
import type { DbDriver } from "../bindings";

export type SqlFormatDialect = "postgresql" | "sqlite";

export type FormatSqlResult = {
  /** Formatted SQL on success, or the original input on failure. */
  sql: string;
  /** Concise single-line error message, or null on success. */
  error: string | null;
};

/** Maps a dbloon driver to the matching sql-formatter dialect. */
export function dialectForDriver(driver: DbDriver): SqlFormatDialect {
  return driver === "sqlite" ? "sqlite" : "postgresql";
}

function formatOptionsFor(driver: DbDriver): FormatOptionsWithLanguage {
  const language = dialectForDriver(driver);
  const base: FormatOptionsWithLanguage = {
    language,
    keywordCase: "upper",
    tabWidth: 2,
    useTabs: false,
    indentStyle: "standard",
    logicalOperatorNewline: "before",
    linesBetweenQueries: 1,
    newlineBeforeSemicolon: false,
  };

  if (language === "postgresql") {
    return {
      ...base,
      language,
      // Preserve PostgreSQL `$1` positional parameters and `:name` placeholders.
      paramTypes: { named: [":"], numbered: ["$"] },
    };
  }

  // SQLite supports `$name` / `$1` parameter tokens in addition to the
  // dialect-default `?NNN`, `:name`, and `@name` forms.
  return {
    ...base,
    language,
    paramTypes: {
      custom: [
        {
          regex: String.raw`\$[a-zA-Z0-9_]+(?:::[a-zA-Z_][a-zA-Z0-9_]*)*(?:\([^)]*\))?`,
          key: (value) => value.slice(1),
        },
      ],
    },
  };
}

function conciseFormatError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const detail = firstLine || "Unknown formatter error.";
  const message = /^could not format sql/i.test(detail)
    ? detail
    : `Could not format SQL: ${detail}`;
  return message.length > 180 ? `${message.slice(0, 177)}…` : message;
}

/**
 * Formats SQL for the active driver. The formatter never throws: on parse or
 * configuration failure it returns the original SQL untouched alongside a
 * concise, single-line error message.
 */
export function formatSql(sql: string, driver: DbDriver): FormatSqlResult {
  if (sql.trim().length === 0) {
    return { sql, error: null };
  }
  try {
    return {
      sql: format(sql, formatOptionsFor(driver)),
      error: null,
    };
  } catch (error) {
    return { sql, error: conciseFormatError(error) };
  }
}

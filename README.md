# dbloon

dbloon is a lightweight, macOS-only SQL client for **PostgreSQL** and **SQLite**,
built with Tauri v2, Rust, and React/TypeScript. It is designed for fast,
everyday database work with a compact native interface and lossless handling of
numeric and JSON data.

## Features

- **Keychain-backed credentials** — connection metadata is stored locally as
  JSON while PostgreSQL passwords live in the macOS Keychain.
- **Streaming queries and cancellation** — results arrive in bounded batches
  over a Tauri channel; in-flight queries can be cancelled from the toolbar or
  with `Cmd+.`.
- **Lossless value transport** — 64-bit integers, exact `NUMERIC` decimals, and
  `JSON`/`JSONB` values cross the Rust/TypeScript boundary through tagged cell
  values without passing through JavaScript `Number()`.
- **Schema browser and multi-database switching** — lazy schema introspection
  for tables, views, materialized views, columns, indexes, and triggers, with
  per-database schema trees and sidebar database selection for PostgreSQL.
- **Safe inline cell editing** — edit simple single-table `SELECT` results
  that have a primary key, review the exact parameterized `UPDATE` statements,
  and commit the batch atomically in one transaction.
- **EXPLAIN plan viewer** — visualize PostgreSQL `EXPLAIN ANALYZE` JSON plans
  and SQLite `EXPLAIN QUERY PLAN` output as a collapsible tree with scan,
  slow-node, and row-estimate warning badges.
- **Query history** — local, searchable history of executed queries stored in
  `<app-config-dir>/history.db` with bounded local retention.
- **`Cmd+K` quick switcher** — jump to loaded relations, switch connections, or
  reopen recent queries from the keyboard.
- **Full-table streaming export** — export tables, views, and materialized
  views as CSV, JSON, or JSON Lines from the schema tree, with column subsets
  and optional `WHERE`, `ORDER BY`, and `LIMIT` clauses and no frontend row cap.
- **Copy-as SQL and clipboard formats** — copy result selections as TSV, CSV,
  JSON, or dialect-aware SQL `INSERT`, multi-row `INSERT`, `UPDATE`, `WHERE`,
  and `IN (...)` statements while preserving exact values.
- **Persistent tabs and workbooks** — workspace tabs, per-tab database
  selection, and connection-independent workbooks with saved queries are
  persisted locally and restored on launch.
- **Native macOS polish** — menu bar actions, keyboard shortcuts, persisted
  window geometry, and graceful shutdown that cancels active work.

## Requirements

- macOS 11 or later (Apple Silicon or Intel)
- Xcode Command Line Tools (`xcode-select --install`)
- Rust 1.92 or newer; the repository pins `rust 1.99.0` in `.mise.toml`
- Node.js (CI uses Node 22) and npm

## Development

Install frontend dependencies once:

```bash
npm install
```

Run the app in development mode:

```bash
npx tauri dev
```

Run the checks used by CI:

```bash
cd src-tauri
cargo check --all-targets
cargo clippy --all-targets -- -D warnings
cargo test
cd ..

npx tsc --noEmit
npx vitest run
npm run build
```

`npm run build` type-checks with `tsc --noEmit` and builds the frontend with
Vite. `npx tauri build` also compiles the Rust binary and bundles the macOS
`.app` and `.dmg`.

For release builds, ad-hoc vs. Developer ID signing, notarization, and
Gatekeeper troubleshooting, see [PACKAGING.md](PACKAGING.md).

## Project layout

- `src/` — React + TypeScript frontend (components, hooks, stores, utilities,
  and generated `ts-rs` bindings in `src/bindings/`)
- `src-tauri/` — Rust backend, Tauri commands, PostgreSQL/SQLite drivers, local
  history/workspace storage, and macOS bundle configuration
- `ARCHITECTURE.md` — detailed description of the current architecture
- `PACKAGING.md` — macOS packaging, signing, and notarization guide
- `CONTRIBUTING.md` — local setup, checks, and pull request guidelines

## Scope and limitations

dbloon is intentionally **macOS-only** and focused on single-statement SQL
workflows:

- One in-flight query, export, or update is allowed per connection; exports and
  updates are mutually exclusive with running queries on the same session.
- Inline editing only supports simple single-table `SELECT` statements against
  base tables with a primary key. Row insert/delete and binary-cell editing are
  not supported.
- The editor executes one statement at a time; multi-statement scripts and
  user-supplied parameter binding are not supported.
- SQLite attached databases and WAL checkpoint management are not exposed.
- Query history and workbooks are local-only; there is no sync, Keychain
  migration/export, or automatic update.
- Export is client-side CSV/JSON/JSONL streaming; server-side `COPY` and
  resumable exports are not implemented.
- Cross-platform packaging and auto-update infrastructure are out of scope.

## License

MIT — see [LICENSE](LICENSE).

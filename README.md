<div align="center">
  <img src="src-tauri/icons/icon.png" width="128" height="128" alt="dbloon icon" />
  <h1>dbloon</h1>
  <p>A lightweight, native macOS SQL client for <strong>PostgreSQL</strong> and <strong>SQLite</strong>.</p>
  <p>
    <img src="https://img.shields.io/badge/platform-macOS%2011%2B-000000?logo=apple&logoColor=white" alt="macOS 11+" />
    <img src="https://img.shields.io/badge/tauri-v2-24C8D8?logo=tauri&logoColor=white" alt="Tauri v2" />
    <img src="https://img.shields.io/badge/rust-1.99%2B-000000?logo=rust&logoColor=white" alt="Rust 1.99+" />
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" />
  </p>
</div>

> [!CAUTION]
> **Read before using:** Almost all code and documentation in this repository were written by DeepSeek and Gemini Hydrogen. I supervise it closely, read the diffs, review the design, and test attentively—but if you run this against anything important without testing it extensively on your own hardware and databases first, you are insane. If LLM-coded projects scare you, please move on.

<!-- Optional: add a screenshot once you capture one -->
<!-- <p align="center"><img src="assets/screenshot.png" alt="dbloon screenshot" width="880" /></p> -->

Built with Tauri v2, Rust, and React/TypeScript, **dbloon** is designed for fast, everyday database work with a compact native interface, keyboard-first workflows, and lossless handling of numeric and JSON data.

---

## Features

- **Lossless value transport** — 64-bit integers, exact `NUMERIC` decimals, `JSON`/`JSONB`, and binary values cross the Rust/TypeScript boundary as tagged cell values without ever passing through JavaScript `Number()`.
- **Streaming queries & cancellation** — Results arrive in bounded batches over a Tauri channel; cancel in-flight queries from the toolbar or with `Cmd+.`.
- **Keychain-backed credentials & SSH tunneling** — Connection metadata is stored locally as JSON while PostgreSQL passwords and SSH secrets live securely in the macOS Keychain. PostgreSQL connections support native SSH tunnels with agent, private-key, or password authentication.
- **Environment badges & read-only guardrails** — Tag connections as production, staging, or local; read-only connections enforce driver/session read-only mode and require explicit confirmation before any write statement.
- **Schema browser, DDL & object inspector** — Lazy schema introspection for tables, views, materialized views, columns, indexes, and triggers, with per-database schema trees and sidebar database selection for PostgreSQL, a DDL viewer, and foreign-key jump/peek navigation.
- **Safe inline editing with staged row changes** — Edit simple single-table `SELECT` results with a primary key, stage row inserts and deletes, review the exact parameterized `UPDATE`/`INSERT`/`DELETE` statements, and commit the batch atomically in a single transaction.
- **EXPLAIN plan viewer** — Visualize PostgreSQL `EXPLAIN ANALYZE` JSON plans and SQLite `EXPLAIN QUERY PLAN` output as a collapsible tree with scan, slow-node, and row-estimate warning badges.
- **Table import & full-table export** — Import CSV/JSON/JSONL with preview, column mapping, and rollback/skip error handling (PostgreSQL fast `COPY ... FROM STDIN` or transactional inserts). Export tables, views, and materialized views as CSV, JSON, or JSON Lines with column subsets, optional `WHERE`/`ORDER BY`/`LIMIT` clauses, and no frontend row cap.
- **Copy-as SQL & clipboard formats** — Copy result selections as TSV, CSV, JSON, or dialect-aware SQL `INSERT`, multi-row `INSERT`, `UPDATE`, `WHERE`, and `IN (...)` statements while preserving exact values.
- **Parameters & SQL formatter** — Prompt for typed `:name` / `$1` bindings with lossless values, and format PostgreSQL or SQLite SQL with `Cmd+Shift+F`.
- **Result exploration** — Column quick filters, opt-in column profiling with click-to-filter local chips, virtual columns promoted from JSON/JSONB paths, in-memory SQLite **Local SQL** over loaded results, and **Watch** mode (`tail -f`-style refresh with live change highlighting).
- **Live session & lock viewer** — Inspect `pg_stat_activity` for PostgreSQL, including blocking PIDs and waits, and cancel or terminate sessions with production/read-only warnings.
- **Query history & `Cmd+K` quick switcher** — Search local query history (`<app-config-dir>/history.db`), jump to loaded relations, switch connections, or reopen recent queries from the keyboard.
- **Persistent tabs & workbooks** — Workspace tabs, per-tab database selection, and connection-independent workbooks with saved queries are restored on launch.
- **Native macOS polish** — Menu bar actions, persisted window geometry, and graceful shutdown that cancels active work.

---

## Keyboard Shortcuts

| Action | Shortcut |
| :--- | :--- |
| Execute statement | `Cmd+Enter` |
| Cancel active query | `Cmd+.` |
| Quick switcher | `Cmd+K` |
| Explain query | `Cmd+Shift+E` |
| Format SQL | `Cmd+Shift+F` |
| Review & commit edits / save workbook query | `Cmd+S` |
| Focus quick filter | `Cmd+Option+F` |
| New query tab | `Cmd+T` |
| Close query tab | `Cmd+W` |
| New connection | `Cmd+N` |
| Toggle sidebar | `Cmd+B` |
| Copy selection (TSV) | `Cmd+C` |

---

## Requirements

- **macOS 11+** (Apple Silicon or Intel)
- **Xcode Command Line Tools** (`xcode-select --install`)
- **Rust 1.99+** (pinned to `rust 1.99.0` in `.mise.toml` and release CI)
- **Node.js** (CI uses Node 22) and npm

---

## Development

Install frontend dependencies:

```bash
npm install
```

Run in development mode:

```bash
npx tauri dev
```

### Checks & Tests

Run the same checks used by CI:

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

### Building Releases

`npm run build` type-checks with `tsc --noEmit` and builds the frontend with Vite. `npx tauri build` compiles the Rust binary and bundles the macOS `.app` and `.dmg`.

For release builds, ad-hoc vs. Developer ID signing, notarization, and Gatekeeper troubleshooting, see [PACKAGING.md](PACKAGING.md).

---

## Project Layout

```text
src/            React + TypeScript frontend (components, hooks, stores, utils, ts-rs bindings)
src-tauri/      Rust backend, Tauri commands, PostgreSQL/SQLite drivers, local storage, bundle config
ARCHITECTURE.md Detailed architecture and IPC contract
PACKAGING.md    macOS packaging, signing, and notarization guide
CONTRIBUTING.md Local setup, checks, and pull request guidelines
```

---

## Scope and Limitations

dbloon is intentionally **macOS-only** and focused on single-statement SQL workflows:

- One in-flight query, export, import, or update is allowed per connection; exports, imports, and updates are mutually exclusive with running queries on the same session. Watch refreshes skip while any operation is active on the connection and never append to query history.
- Inline editing only supports simple single-table `SELECT` statements against base tables with a primary key. Staged row inserts, edits, and deletes are reviewed and committed atomically in one transaction; binary (`bytea`/`BLOB`) cells remain read-only in the inline editor.
- The editor executes one statement at a time; multi-statement scripts are not supported. Single-statement parameter binding (`:name` / `$N`) is supported through the parameter prompt.
- SQLite attached databases and WAL checkpoint management are not exposed.
- Query history, workspace tabs, workbooks, Local SQL snapshots, column profiles, virtual columns, and local filters are local-only and in-memory; there is no sync, Keychain migration/export, or automatic update.
- Table export is client-side CSV/JSON/JSONL streaming with no frontend row cap, and resumable exports are not implemented. Table import uses server-side PostgreSQL `COPY ... FROM STDIN` (CSV, rollback mode) or parameterized `INSERT`s (skip mode, JSON/JSONL, SQLite); server-side `COPY TO` export is not implemented.
- Cross-platform packaging and auto-update infrastructure are out of scope.

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, CI checks, and pull request guidelines.

## License

MIT — see [LICENSE](LICENSE).

# dbloon — Architecture Specification (Proposed)

Status: **Approved — Phases 1–5E implemented (connection management, query engine, schema introspection, frontend UI, safe inline cell editing, EXPLAIN plan viewer, query history, quick switcher, streaming export, full table export, native macOS menu bar, window-state persistence, graceful shutdown, release packaging), plus persistent workspace tabs, connection-labeled tab names with per-tab database switching, connection-independent workbooks, and sidebar multi-database inspection.**

dbloon is a lightweight, macOS-only native SQL client for **PostgreSQL** and **SQLite**, built with Tauri v2 (Rust backend, React + TypeScript + Vite frontend).

## 1. Non-negotiable constraints

- **No `tauri-plugin-sql`.** All database access uses custom Tauri commands and our own Rust driver layer.
- **PostgreSQL:** `tokio-postgres`, with TLS configured through `tokio-postgres-rustls` behind a pluggable TLS factory.
- **SQLite:** `rusqlite` with the `bundled` feature. Connections are owned by a blocking worker executed via `tokio::task::spawn_blocking`.
- **Safe numeric transport:** PostgreSQL `INT8`/`BIGINT`, `INT2`/`INT4`, `NUMERIC`, and all SQLite integers are **never** serialized as JSON numbers. Values cross IPC only through the tagged `CellValue` enum; 64-bit integers and exact decimals are strings.
- **Streaming:** Result rows are delivered incrementally with `tauri::ipc::Channel<QueryEvent>` in bounded batches.
- **Row limits:** Every query has an effective row cap. The backend applies a default and a hard maximum; the frontend cannot raise it above the hard maximum.
- **Cancellation:** Every in-flight query can be cancelled explicitly — `CancelToken` for PostgreSQL, `InterruptHandle` (plus a progress handler guard) for SQLite.
- **One in-flight query per connection.** This keeps cancellation unambiguous (`CancelToken` is per-connection) and avoids interleaved results/transactions on a single session.

## 2. Directory layout

### 2.1 `src-tauri/src/`

```text
src-tauri/src/
├── main.rs                      # Binary entry point; calls dbloon_lib::run()
├── lib.rs                       # Tauri builder, state management, command registration, menu/event wiring
├── menu.rs                      # Native macOS menu bar + menu-action event bridge (Phase 5D)
├── window_state.rs              # Window geometry/maximized persistence + monitor-bounds clamping (Phase 5D)
├── state.rs                     # ConnectionManager: saved metadata JSON + live sessions + export orchestration + shutdown
├── history.rs                   # Local app-private query history SQLite store (history.db)
├── workspace.rs                 # Local workspace tabs + connection-independent workbooks SQLite store (workspace.db)
├── credentials.rs               # CredentialStore trait + macOS Keychain (keyring) store
├── error.rs                     # AppError, ErrorCode, driver-error -> IPC error mapping
│
├── models/                      # Shared IPC models (single source of truth; ts-rs exported)
│   ├── mod.rs
│   ├── connection.rs            # ConnectionConfig, DbDriver, SslMode, ConnectionInfo, ...
│   ├── schema.rs                # SchemaNode, SchemaNodeKind, ColumnMeta, RelationInfo
│   ├── value.rs                 # CellValue and constructors / decimal & base64 helpers
│   ├── query.rs                 # QueryRequest, QueryBatch, QueryEvent, QueryStats, limits
│   ├── update.rs                # BatchUpdateRequest/RowUpdate/UpdateAssignment/Result (Phase 5A)
│   ├── history.rs               # QueryHistoryEntry, HistoryStatus (Phase 5C)
│   ├── export.rs                # ExportFormat, QueryExportResult (Phase 5C)
│   └── workspace.rs             # WorkspaceTab, Workbook, WorkbookQuery
│
├── commands/                    # Thin Tauri command adapters only (no driver logic)
│   ├── mod.rs
│   ├── connection.rs            # list/save/delete/test/connect/disconnect (Phase 1)
│   ├── schema.rs                # schema_get_roots / children / columns / relation_info (Phase 3/5A)
│   ├── update.rs                # execute_batch_update (Phase 5A)
│   ├── query.rs                 # query_execute / query_cancel (Phase 2)
│   ├── history.rs               # history_list / history_delete / history_clear (Phase 5C)
│   ├── export.rs                # query_export (Phase 5C)
│   └── workspace.rs             # workspace_* tab persistence + workbook_* CRUD commands
│
├── db/
│   ├── mod.rs                   # SessionHandle, driver-agnostic session interface, constants
│   ├── cancel.rs                # CancelHandle, query registry entries, RAII cleanup guard
│   ├── update.rs                # Request validation + parameterized UPDATE SQL builder (Phase 5A)
│   ├── export.rs                # Streaming CSV/JSON/JSONL formatter + temp-file publish guard (Phase 5C)
│   ├── postgres/
│   │   ├── mod.rs
│   │   ├── connect.rs           # Config building, connect, connection future supervision
│   │   ├── tls.rs               # PgTlsFactory: SslMode -> MakeTlsConnect (rustls / NoTls)
│   │   ├── session.rs           # Per-connection actor, mailbox, serialized operations
│   │   ├── schema.rs            # pg_catalog introspection
│   │   ├── query.rs             # prepare, stream, batching, row cap, cancel handling
│   │   ├── catalog.rs           # pg_type metadata cache / type resolution
│   │   ├── value.rs             # OID-driven binary/text -> CellValue decoders
│   │   ├── update.rs            # BEGIN/UPDATE/COMMIT batch with text-format bind params (Phase 5A)
│   │   └── export.rs            # Async streaming export via query_raw/simple_query_raw (Phase 5C)
│   └── sqlite/
│       ├── mod.rs
│       ├── connect.rs           # Open flags, busy timeout, spawn_blocking worker startup
│       ├── session.rs           # Blocking actor, mailbox, InterruptHandle ownership
│       ├── schema.rs            # sqlite_master / PRAGMA introspection
│       ├── query.rs             # prepare, step loop, batching, row cap, interrupt handling
│       ├── value.rs             # rusqlite ValueRef -> CellValue
│       ├── update.rs            # rusqlite transaction batch with bound params (Phase 5A)
│       └── export.rs            # Streaming step loop + buffered file writer (Phase 5C)
│
├── ipc/
│   ├── mod.rs
│   └── query_bridge.rs          # Internal mpsc<QueryEvent> -> tauri::ipc::Channel<QueryEvent>
│
└── util/
    ├── mod.rs
    ├── batching.rs              # Row-count / soft-byte-size batch policy
    └── encoding.rs              # Base64, canonical decimal strings, finite-float guard
```

Notes:

- `models/` contains no database or Tauri dependencies beyond serialization derives. Both the Tauri command layer and the driver layer use these types.
- `db/` does not depend on `tauri::ipc::Channel`. Drivers emit `QueryEvent`s through an internal bounded `tokio::sync::mpsc` channel; `ipc/query_bridge.rs` forwards them to the Tauri `Channel`. This keeps the driver layer testable without a webview.
- Driver-specific SQL and decoding live under `db/postgres/` and `db/sqlite/`; commands contain no SQL.
- Rust is the source of truth for IPC types. They are exported to TypeScript with `ts-rs` into `src/bindings/`. Generated bindings are checked in, and a CI check fails if regeneration produces a diff.

### 2.2 `src/`

```text
src/
├── main.tsx                     # React bootstrap
├── App.tsx                      # Top-level application shell
├── styles.css                   # Global styles / theme tokens
│
├── bindings/                    # Generated from Rust models — do not edit by hand
│   ├── index.ts
│   └── ...
│
├── api/                         # Typed wrappers around Tauri invoke + Channel
│   ├── invoke.ts                # invoke<T>() helper; normalizes thrown values to AppError
│   ├── connections.ts           # connection_* wrappers
│   ├── schema.ts                # schema_* wrappers (including relation metadata)
│   ├── query.ts                 # query_execute with Channel<QueryEvent> lifecycle, query_cancel
│   ├── update.ts                # execute_batch_update wrapper (Phase 5A)
│   ├── history.ts               # history_list / history_delete / history_clear (Phase 5C)
│   ├── export.ts                # Native save dialog + query_export wrapper (Phase 5C/5E)
│   ├── workspace.ts             # workspace_load_tabs / workspace_save_tabs
│   └── workbooks.ts             # workbook_* CRUD + query wrappers
│
├── stores/
│   ├── connections.ts           # Live sessions, connection form state
│   ├── schemaTree.ts            # Lazy per-(connectionId, databaseName) tree/column cache, sidebar DB selection, relation-info cache
│   ├── tableExports.ts          # Full-table export job/toast lifecycle (Phase 5E)
│   ├── workbooks.ts             # Connection-independent workbooks + saved queries
│   └── queries.ts               # Query tabs (custom title, connection, database, workbook link), in-flight status, result state, staged edits, explain plans, export state
│
├── hooks/
│   ├── useQueryExecution.ts     # Starts a query/explain, consumes events, invokes cancel
│   ├── useEditability.ts        # Single-table SELECT + PK editability resolution
│   ├── useExport.ts             # Save-dialog + query_export lifecycle/cancel (Phase 5C)
│   ├── useTableExport.ts        # Full-table export start/cancel over query_export (Phase 5E)
│   ├── useSchemaTree.ts         # Lazy expansion via schema_get_children / schema_get_columns
│   ├── useWorkspacePersistence.ts # Startup tab restore + debounced workspace_save_tabs + close flush
│   └── useDatabases.ts          # Per-connection list_databases cache/loader for sidebar and tab DB switchers
│
├── components/
│   ├── layout/                  # App shell, split panes, tabs
│   ├── connections/             # Connection dialog/list (no password persistence)
│   ├── schema/                  # Schema tree + sidebar database switcher, ExportTableModal, TableExportToasts (Phase 5E)
│   ├── editor/                  # SQL editor, selection/cursor statement extraction, Explain trigger, database switcher
│   ├── workbooks/               # Workbooks sidebar panel + Save to Workbook modal
│   ├── results/                 # Virtualized grid, inline editor, commit modal, inspector, explain tree, export toolbar
│   └── common/                  # Buttons, dialogs, spinners, error banner, QuickSwitcher modal (Phase 5C)
│
├── utils/
│   ├── appActions.ts            # Menu action listener/types, keyboard mapping, duplicate-action gate (Phase 5D)
│   ├── cell.ts                  # Lossless CellValue display/formatting (never Number(I64))
│   ├── copySql.ts               # Dialect-aware SQL literal/INSERT/UPDATE/WHERE/IN formatters
│   ├── sql.ts                   # Quote identifiers, determine statement at cursor/selection
│   ├── editability.ts           # Conservative single-table SELECT + PK mapping analysis
│   ├── edits.ts                 # Staged edit helpers, cell validation, SQL diff preview
│   ├── explain.ts               # EXPLAIN SQL wrappers + PostgreSQL/SQLite plan parsers (Phase 5B)
│   ├── exportTable.ts           # Quoted export SELECT builder/validation + filename helper (Phase 5E)
│   └── quickSwitcher.ts         # Loaded relation flattening, token matching, SQL snippets (Phase 5C)
│
└── types/
    └── ui.ts                    # UI-only types: SchemaTreeNode, QueryTab, ResultState, etc.
```

Frontend tree nodes extend the IPC `SchemaNode` with client-only state:

```ts
type SchemaTreeNode = SchemaNode & {
  children?: SchemaNode[];      // undefined = not loaded; [] = loaded and empty
  childrenState: "unloaded" | "loading" | "loaded" | "error";
};
```

The backend never returns embedded children; the frontend merges results from `schema_get_children` into its local tree state.

## 3. Wire conventions

- JSON object fields are **camelCase**; command names remain **snake_case**.
- Tauri command argument keys are **camelCase** in JavaScript (`connection_id` in Rust becomes `connectionId` in JS).
- `Option<T>` fields serialize as `null` (we do not omit null keys), so TypeScript types use explicit `| null`.
- Shared IDs (`ConnectionId`, `QueryId`, `NodeId`) are opaque strings to the frontend.
- `QueryId` is a client-generated UUID v4, allowing cancellation even before the `started` event arrives.
- No raw `serde_json::Value` is used for query cell data. Cells are always `CellValue`.
- Non-finite floats (`NaN`, `±Infinity`) cannot be represented in JSON. They are serialized as `{ type: "text", value: "NaN" | "Infinity" | "-Infinity" }`. `F64` always contains a finite number.
- `Bytes` values are standard base64 strings (RFC 4648, padded). Values are sent whole; the backend does not silently truncate a cell.
- `I64` values are canonical signed decimal strings without leading zeros or `+` (e.g. `"-9223372036854775808"`).
- `Json` values are raw JSON text, not parsed JS objects. The UI must not round-trip JSON through JS numbers when editing; it displays/copies the raw text and may parse a lossless copy only for formatting.

## 4. Shared Rust ↔ TypeScript types

The TypeScript definitions below are the canonical wire contract. Rust models use matching `serde` attributes and derive `ts_rs::TS`; serialization tests lock the wire format.

### 4.1 Connections

```rust
pub type ConnectionId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum DbDriver {
    Postgres,
    Sqlite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "driver", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ConnectionConfig {
    Postgres {
        id: ConnectionId,
        name: String,
        host: String,
        port: u16,
        database: String,
        username: String,
        ssl_mode: SslMode,
        ssl_root_cert_path: Option<String>, // PEM file; required for verify* with a private CA
        connect_timeout_ms: u64,
    },
    Sqlite {
        id: ConnectionId,
        name: String,
        path: String,                       // absolute path to the database file
        read_only: bool,
        create_if_missing: bool,            // ignored/rejected when read_only is true
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub connection_id: ConnectionId,
    pub name: String,
    pub driver: DbDriver,
    pub database: String,     // PostgreSQL database name; "main" for SQLite
    pub server_version: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub server_version: String,
    pub latency_ms: u64,
}
```

```ts
export type ConnectionId = string;

export type DbDriver = "postgres" | "sqlite";
export type SslMode = "disable" | "prefer" | "require" | "verifyCa" | "verifyFull";

export type ConnectionConfig =
  | {
      driver: "postgres";
      id: ConnectionId;
      name: string;
      host: string;
      port: number;
      database: string;
      username: string;
      sslMode: SslMode;
      sslRootCertPath: string | null;
      connectTimeoutMs: number;
    }
  | {
      driver: "sqlite";
      id: ConnectionId;
      name: string;
      path: string;
      readOnly: boolean;
      createIfMissing: boolean;
    };

export type ConnectionInfo = {
  connectionId: ConnectionId;
  name: string;
  driver: DbDriver;
  database: string;
  serverVersion: string;
  readOnly: boolean;
};

export type ConnectionTestResult = {
  serverVersion: string;
  latencyMs: number;
};
```

**Passwords are not part of `ConnectionConfig`.** Saved connection metadata (non-secret fields) is persisted as JSON in the Tauri app config directory (`connections.json`). PostgreSQL passwords are stored in the macOS Keychain via the `keyring` crate, keyed by the connection UUID, and are supplied separately to `save_connection` / `test_connection`; they are never returned to the frontend, logged, or written to the metadata JSON. A missing password is allowed (e.g. trust auth); an unsaved test can supply `passwordOverride`. `KeyringCredentialStore` keeps a per-process in-memory cache keyed by connection UUID: a successful Keychain read seeds the cache (so connect/test/reconnect flows in one app run do not re-open the Keychain for that connection), and a successful save updates it directly (so connecting right after saving does not read the Keychain back). Deletes remove the cached entry. The cache is never persisted; each new app process reads the Keychain again on first use. On ad-hoc signed development builds macOS may still show its Keychain authorization dialog on that first read after a rebuild because the binary's code signature/ACL no longer matches the existing item; signed release builds prompt only until the user grants the app access (e.g. Always Allow).

### 4.2 Schema

```rust
pub type NodeId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SchemaNodeKind {
    Database,
    Schema,
    Folder,
    Table,
    View,
    MaterializedView,
    Column,
    Index,
    Constraint,
    Trigger,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SchemaNode {
    pub id: NodeId,
    pub parent_id: Option<NodeId>,
    pub kind: SchemaNodeKind,
    pub name: String,
    pub detail: Option<String>, // e.g. column "bigint NOT NULL PK"; otherwise None
    pub expandable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMeta {
    pub name: String,
    pub type_name: String,       // display name, e.g. "int8", "numeric(10,2)", "TEXT"
    pub type_oid: Option<u32>,   // PostgreSQL type OID; null for SQLite
    pub nullable: Option<bool>,  // None when unknown (e.g. ad-hoc result columns)
    pub primary_key: bool,       // false when not applicable/unknown
}
```

```ts
export type NodeId = string;

export type SchemaNodeKind =
  | "database"
  | "schema"
  | "folder"
  | "table"
  | "view"
  | "materializedView"
  | "column"
  | "index"
  | "constraint"
  | "trigger";

export type SchemaNode = {
  id: NodeId;
  parentId: NodeId | null;
  kind: SchemaNodeKind;
  name: string;
  detail: string | null;
  expandable: boolean;
};

export type ColumnMeta = {
  name: string;
  typeName: string;
  typeOid: number | null;
  nullable: boolean | null;
  primaryKey: boolean;
};
```

`SchemaNode.id` is opaque, issued by the backend and valid for the lifetime of the connection. A per-session node registry maps IDs to structured `NodeKey`s; the frontend never constructs or interpolates an ID. The backend resolves the `NodeKey` and uses catalog queries with bound parameters (or safely quoted identifiers) — never raw SQL string interpolation from IPC input.

Tree shape:

- **PostgreSQL roots:** user schemas from `pg_namespace` (excluding `pg_catalog`, `information_schema`, `pg_toast`, and `pg_temp_*` by default).
  `schema` → folders (`Tables`, `Views`, `Materialized Views`) → relation → folders (`Columns`, `Indexes`, `Constraints`, `Triggers`) → leaf nodes.
- **SQLite roots:** one `database` node named `main` → folders (`Tables`, `Views`) → relation → folders (`Columns`, `Indexes`, `Triggers`) → leaf nodes.
- `expandable` is an upfront hint (`true` for schema/database/folder/table/view, `false` for leaves). `expandable = true` may still yield zero children.
- Schema expansion is always read live from the catalog (no table/column cache); node IDs remain stable across expansions while the connection lives.

### 4.3 Cell values

```rust
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", content = "value")]
pub enum CellValue {
    #[serde(rename = "null")]   Null,
    #[serde(rename = "bool")]   Bool(bool),
    #[serde(rename = "i64")]    I64(String),
    #[serde(rename = "f64")]    F64(f64),
    #[serde(rename = "text")]   Text(String),
    #[serde(rename = "json")]   Json(String),
    #[serde(rename = "bytes")]  Bytes(String),
}
```

```ts
export type CellValue =
  | { type: "null" }
  | { type: "bool"; value: boolean }
  | { type: "i64"; value: string }    // signed 64-bit decimal string
  | { type: "f64"; value: number }    // finite only
  | { type: "text"; value: string }
  | { type: "json"; value: string }   // raw JSON text
  | { type: "bytes"; value: string }; // base64
```

Wire examples:

```json
{ "type": "null" }
{ "type": "bool", "value": true }
{ "type": "i64", "value": "9223372036854775807" }
{ "type": "f64", "value": 3.5 }
{ "type": "text", "value": "hello" }
{ "type": "json", "value": "{\"id\":9223372036854775807}" }
{ "type": "bytes", "value": "3q2+7w==" }
```

Value mapping rules:

| Source value | `CellValue` |
|---|---|
| SQL `NULL` | `Null` |
| PostgreSQL `bool` | `Bool` |
| PostgreSQL `int2`, `int4`, `int8`, `oid` | `I64(decimal string)` — uniform for all integer widths |
| PostgreSQL `float4`, `float8` | `F64` if finite; otherwise `Text("NaN" / "Infinity" / "-Infinity")` |
| PostgreSQL `numeric` | `Text(exact decimal string)` — preserves precision and scale |
| PostgreSQL `text`, `varchar`, `bpchar`, `name`, `uuid`, date/time/timestamp/interval, network types, enums | `Text(PostgreSQL text representation)` |
| PostgreSQL `json`, `jsonb` | `Json(raw JSON text)` |
| PostgreSQL `bytea` | `Bytes(base64)` |
| SQLite `NULL` | `Null` |
| SQLite `INTEGER` (`i64`) | `I64(decimal string)` — always, regardless of declared type |
| SQLite `REAL` | `F64` if finite; otherwise `Text` |
| SQLite `TEXT` | `Text` |
| SQLite `BLOB` | `Bytes(base64)` |

Driver decoder notes:

- **PostgreSQL decoding is OID-driven.** Decoders are implemented for the scalar OIDs above, domains (resolved to base type), enums (decoded as text), and arrays whose element type is supported (decoded as PostgreSQL array text, not as a JSON array). `numeric` is decoded from PostgreSQL's binary format to an exact decimal string, never through `f64`.
- **Unrecognized result OIDs use PostgreSQL's text output.** `prepare` never fails merely because an output column has an OID outside our strict decoder set. Ranges, composites, and extension types such as `citext`, `ltree`, and `vector` are requested/rendered in PostgreSQL text format and decoded to `CellValue::Text`, so `SELECT *` remains usable on real schemas. Strict OID-driven decoding still applies to every supported type (integers, booleans, floats, numeric, JSON/JSONB, bytea, etc.); the text fallback must never route numeric or 64-bit integer values through JS numbers.
- Dates/timestamps are rendered as ISO-like text in the session's PostgreSQL format using fixed UTC offsets for `timestamptz`; the frontend never converts them through JS `Date` for display or comparison.
- **Frontend numeric handling (`utils/cell.ts`):** `CellValue::I64` values are opaque decimal strings on the wire. Any UI sorting, range comparison, or arithmetic on `I64` must convert with `BigInt(value)` — never lexicographic string comparison and never `Number(value)`. The same rule applies to `rowsAffected` and numeric values in `Json`; use `BigInt` or a big-decimal string comparator, not JS numbers.
- SQLite decoding uses the actual storage class of each cell (`ValueRef`), not the declared column type; mixed-type columns are handled cell by cell. SQLite booleans are integers (`I64`) because SQLite has no distinct boolean storage class.

### 4.4 Queries and events

```rust
pub type QueryId = String;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueryRequest {
    pub query_id: QueryId,
    pub connection_id: ConnectionId,
    #[serde(default)]
    pub database_name: Option<String>, // None = connection configured default; "main" for SQLite
    pub sql: String,                 // exactly one SQL statement
    #[serde(default)]
    pub row_cap: Option<u32>,        // None = default; Some(0) = invalid; clamped to max
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueryBatch {
    pub query_id: QueryId,
    pub batch_index: u64,            // contiguous from 0 within this query
    pub rows: Vec<Vec<CellValue>>,   // each row has started.columns.len() cells
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QueryStats {
    pub query_id: QueryId,
    pub rows_returned: u64,           // rows delivered in batches (<= row_cap)
    pub rows_affected: Option<String>, // decimal string, or null if unknown/not applicable
    pub duration_ms: u64,
    pub canceled: bool,               // client cancellation took effect
    pub truncated: bool,              // stopped because a (row_cap + 1)-th row existed
    pub row_cap: u32,                 // effective cap used by the backend
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum QueryEvent {
    Started {
        query_id: QueryId,
        columns: Vec<ColumnMeta>,
    },
    Batch {
        batch: QueryBatch,
    },
    Finished {
        query_id: QueryId,
        stats: QueryStats,
    },
    Failed {
        query_id: QueryId,
        error: AppError,
    },
}
```

```ts
export type QueryId = string;

export type QueryRequest = {
  queryId: QueryId;
  connectionId: ConnectionId;
  databaseName: string | null;
  sql: string;
  rowCap?: number | null;
};

export type QueryBatch = {
  queryId: QueryId;
  batchIndex: number;
  rows: CellValue[][];
};

export type QueryStats = {
  queryId: QueryId;
  rowsReturned: number;
  rowsAffected: string | null;
  durationMs: number;
  canceled: boolean;
  truncated: boolean;
  rowCap: number;
};

export type QueryEvent =
  | { type: "started"; queryId: QueryId; columns: ColumnMeta[] }
  | { type: "batch"; batch: QueryBatch }
  | { type: "finished"; queryId: QueryId; stats: QueryStats }
  | { type: "failed"; queryId: QueryId; error: AppError };
```

Event contract:

- A request accepted by `query_execute` emits **exactly one terminal event**: `finished` or `failed`.
- `started` is emitted once, after statement preparation produces result metadata, and before any `batch`. If preparation fails or the query is cancelled/fails before preparation completes, `failed` or a cancelled `finished` may arrive **without** a preceding `started` (in that case there are no columns and no rows).
- `batch` events only follow `started`; `batchIndex` is contiguous from `0`; no empty batches are sent. Rows are never split across batches.
- `finished` covers success, user cancellation (`canceled: true`), and row-cap truncation (`truncated: true`). `failed` covers SQL, connection, and unsupported-type errors after acceptance. A SQL error occurring after some batches have been delivered is reported as `failed`; the UI keeps already-received rows and displays the error.
- `rowsAffected` is a decimal string when the driver reports an affected-row count for a completed statement (including completed `UPDATE ... RETURNING`). It is `null` for ordinary row-returning queries (`SELECT`), for `DDL` where no count applies (SQLite reports `"0"` for many DDL statements; that is allowed), and whenever the statement is canceled or aborted by the row cap.
- For non-row statements, `started` is emitted with `columns: []`.
- `QueryBatch.queryId` matches the enclosing query; the channel carries events for one query only.

Limits (backend constants; `models/query.rs`):

| Constant | Value | Meaning |
|---|---|---|
| `DEFAULT_ROW_CAP` | `10_000` | Used when `rowCap` is omitted/`null` |
| `MAX_ROW_CAP` | `100_000` | Hard maximum; larger values are clamped, never rejected for being large |
| `ROW_BATCH_ROWS` | `256` | Target maximum rows per `QueryBatch` |
| `ROW_BATCH_TARGET_BYTES` | `1 MiB` (estimated) | Soft payload target; a single row larger than this is still sent whole |

`rowCap = 0` is rejected as `invalidRequest`. The effective cap is reported in `QueryStats.rowCap`.

### 4.5 Errors

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    InvalidRequest,
    ConnectionExists,
    ConnectionBusy,
    ConnectionNotFound,
    ConnectionFailed,
    SchemaFailed,
    QueryFailed,
    Unsupported,
    CredentialFailed,
    StorageFailed,
    Internal,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,          // human-readable, sanitized (never contains passwords)
    pub sql_state: Option<String>, // PostgreSQL SQLSTATE; null for SQLite
    pub native_code: Option<i64>,  // SQLite result code; null for PostgreSQL
    pub detail: Option<String>,    // PostgreSQL DETAIL
    pub hint: Option<String>,      // PostgreSQL HINT
    pub position: Option<u32>,     // PostgreSQL 1-based character position in SQL
}
```

```ts
export type ErrorCode =
  | "invalidRequest"
  | "connectionExists"
  | "connectionBusy"
  | "connectionNotFound"
  | "connectionFailed"
  | "schemaFailed"
  | "queryFailed"
  | "unsupported"
  | "credentialFailed"
  | "storageFailed"
  | "internal";

export type AppError = {
  code: ErrorCode;
  message: string;
  sqlState: string | null;
  nativeCode: number | null;
  detail: string | null;
  hint: string | null;
  position: number | null;
};
```

`AppError` implements `Serialize` and is used both as the command rejection type and as `QueryEvent::Failed.error`. PostgreSQL SQLSTATE is preserved verbatim; SQLite extended result codes go in `nativeCode`. Internal driver errors are mapped centrally in `error.rs`; panic payloads and secrets are never forwarded.

### 4.6 Inline editing and batch updates (Phase 5A)

```rust
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RelationInfo {
    pub schema: Option<String>,       // canonical PostgreSQL schema; None for SQLite
    pub name: String,
    pub kind: SchemaNodeKind,         // table / view / materializedView
    pub columns: Vec<ColumnMeta>,     // ordered catalog metadata incl. primary_key
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssignment {
    pub column: String,
    pub value: CellValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RowUpdate {
    pub pk_values: Vec<CellValue>,        // aligns with BatchUpdateRequest.pk_columns
    pub assignments: Vec<UpdateAssignment>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateRequest {
    pub connection_id: ConnectionId,
    pub schema: Option<String>,
    pub table: String,
    pub pk_columns: Vec<String>,
    pub rows: Vec<RowUpdate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateResult {
    pub rows_updated: String,             // decimal string
}
```

`CellValue` values in `BatchUpdateRequest` are bound as driver parameters; they are never interpolated into SQL text. Each `RowUpdate` becomes one parameterized `UPDATE … SET … WHERE <pk> = …` statement with `assignments` parameters followed by `pk_values` parameters. The backend validates the request (non-empty table/rows/PK columns, unique columns per row, finite floats, parseable `i64`, valid base64 bytes) before starting a transaction.

### 4.7 Query history and streaming export (Phase 5C)

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum HistoryStatus {
    Success,
    Canceled,
    Failed,
    Truncated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: i64,
    pub connection_id: ConnectionId,
    pub connection_name: String,
    pub driver: DbDriver,
    pub sql: String,
    pub executed_at: u64, // compatible JS number; Unix epoch milliseconds (UTC)
    pub duration_ms: u64,
    pub rows_returned: u64,
    pub status: HistoryStatus,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Csv,
    Json,
    Jsonl,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct QueryExportResult {
    pub query_id: QueryId,
    pub format: ExportFormat,
    pub destination_path: String,
    pub rows_exported: u64,
    pub bytes_written: u64,
    pub duration_ms: u64,
    pub canceled: bool, // true when cancelled; partial file was removed
}
```

```ts
export type HistoryStatus = "success" | "canceled" | "failed" | "truncated";

export type QueryHistoryEntry = {
  id: number;
  connectionId: ConnectionId;
  connectionName: string;
  driver: DbDriver;
  sql: string;
  executedAt: number; // Unix epoch milliseconds (UTC)
  durationMs: number;
  rowsReturned: number;
  status: HistoryStatus;
  errorMessage: string | null;
};

export type ExportFormat = "csv" | "json" | "jsonl";

export type QueryExportResult = {
  queryId: QueryId;
  format: ExportFormat;
  destinationPath: string;
  rowsExported: number;
  bytesWritten: number;
  durationMs: number;
  canceled: boolean;
};
```

The local history database lives at `<app-config-dir>/history.db` (sibling of `connections.json`, never inside a user target database) and is created/opened by `ConnectionManager::load`. Its `query_history` table has columns `id`, `connection_id`, `connection_name`, `driver`, `sql`, `executed_at`, `duration_ms`, `rows_returned`, `status`, `error_message`, plus indexes on `(executed_at DESC, id DESC)` and `(connection_id, executed_at DESC, id DESC)`. Stored SQL is capped at 100,000 UTF-8 bytes (marker `\n-- [sql truncated]`), error messages at 8,000 bytes, and each insert prunes entries beyond the newest 5,000 ordered by `executed_at DESC, id DESC`. `HistoryStatus` matches the `status` CHECK values; `executed_at` is Unix epoch milliseconds.

### 4.7 Workspace tabs and connection-independent workbooks

Workspace persistence lives in `<app-config-dir>/workspace.db` (sibling of `connections.json` and `history.db`, never in a user target database), opened by `ConnectionManager::load` through `workspace.rs`. Result rows are **never** persisted — only tab metadata, SQL text, connection/database association, workbook linkage, order, active tab, and optional cursor offset.

Tables:

```sql
CREATE TABLE workspace_tabs (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  custom_title TEXT,
  sql TEXT NOT NULL,
  connection_id TEXT,
  database_name TEXT,
  workbook_id TEXT,
  workbook_query_id TEXT,
  sort_order INTEGER NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  cursor_offset INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE workbooks (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE workbook_queries (
  id TEXT PRIMARY KEY NOT NULL,
  workbook_id TEXT NOT NULL REFERENCES workbooks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  sql TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

IPC models (`models/workspace.rs`, ts-rs exported): `WorkspaceTab { id, title, customTitle, sql, connectionId, databaseName, workbookId, workbookQueryId, sortOrder, isActive, cursorOffset, updatedAt }`, `Workbook { id, name, createdAt, updatedAt }`, and `WorkbookQuery { id, workbookId, title, sql, sortOrder, updatedAt }`.

- `workspace_save_tabs(tabs, activeTabId)` replaces all rows atomically in one SQLite transaction and marks the active row from `activeTabId` (or preserves per-tab `isActive` when omitted). `workspace_load_tabs()` returns rows ordered by `sort_order ASC, id ASC`.
- Frontend `hooks/useWorkspacePersistence.ts` loads saved tabs on startup (restoring tab SQL, custom title, connection/database, workbook linkage, order, and active tab), then debounces `workspace_save_tabs` (~300 ms) on any workspace-relevant tab change (SQL edit, tab create/close/reorder/switch, connection/database/custom title/workbook link changes). On Tauri window close it prevents immediate destroy once, flushes the final snapshot, then destroys the window; `beforeunload` also triggers a best-effort save.
- Restored tabs whose `connection_id` is disconnected or no longer exists remain open with a disconnected/missing indicator; the user can reassign the connection from the tab context menu before running.
- **Workbooks are connection-independent.** Workbooks and saved queries never store a connection ID or database. Opening a saved query creates a tab linked by `workbookId` + `workbookQueryId`, running against whatever connection/database is selected on that tab. A linked tab shows a subtle saved/dirty indicator; `Cmd+S` with no staged cell edits updates the linked saved workbook query (`workbook_update_query`). Deleting a workbook cascades deletion of its `workbook_queries` (both `ON DELETE CASCADE` and an explicit transaction delete for safety).
- **Per-tab database switcher.** Every query tab has a `database_name` (persisted in `workspace_tabs.database_name`). The editor toolbar renders a compact dropdown loaded from `list_databases(connection_id)` (`pg_catalog.pg_database WHERE datistemplate = false AND datallowconn = true ORDER BY datname` for PostgreSQL; `["main"]` for SQLite, shown as a disabled single option). `query_execute` (`QueryRequest.database_name`), `schema_*` (`database_name` argument), `execute_batch_update` (`BatchUpdateRequest.database_name`), and `query_export` (`database_name` argument) all target the tab database, defaulting to the connection's configured database when omitted.
- **PostgreSQL `(connection_id, database)` sessions.** PostgreSQL binds a connection to one database at connect time, so the backend does **not** issue `USE <db>`; instead live sessions are stored in `HashMap<SessionKey { connection_id, database }, Arc<ActiveSession>>`. `connect(connection_id)` opens the configured default database; operating on another database lazily opens/reuses a separate session keyed by `(connection_id, database)` using the same saved config (database overridden) and macOS Keychain password. SQLite resolves every request to `(connection_id, "main")`. `disconnect(connection_id)` closes all sessions for that connection. Schema node registries and busy/schema-operation slots are per session, so queries/schema work on different databases of the same connection are isolated; cancellation handles remain registered per query and `cancel_queries_for_connection` cancels all in-flight work for a connection.

## 5. Tauri commands

All commands are registered in `lib.rs` with `tauri::generate_handler![...]`; no SQL plugin is registered. Command arguments are camelCase on the JS side.

```rust
use tauri::ipc::Channel;
use tauri::State;

// Connection lifecycle — Phase 1 (implemented) --------------------------------
// State is Arc<ConnectionManager>, which owns internal Mutex-protected metadata,
// live sessions, and in-progress connect tracking (never held across await).

#[tauri::command]
pub fn list_connections(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<ConnectionConfig>, AppError>;

#[tauri::command]
pub async fn save_connection(
    state: State<'_, Arc<ConnectionManager>>,
    config: ConnectionConfig,
    password: Option<String>,
) -> Result<ConnectionConfig, AppError>;

#[tauri::command]
pub async fn delete_connection(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
) -> Result<(), AppError>;

#[tauri::command]
pub async fn test_connection(
    state: State<'_, Arc<ConnectionManager>>,
    config: ConnectionConfig,
    password_override: Option<String>,
) -> Result<ConnectionTestResult, AppError>;

#[tauri::command]
pub async fn connect(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
) -> Result<ConnectionInfo, AppError>;

#[tauri::command]
pub async fn disconnect(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
) -> Result<(), AppError>;

#[tauri::command]
pub async fn list_databases(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
) -> Result<Vec<String>, AppError>;

// Schema introspection — Phase 3 (implemented) -------------------------------
// All schema commands accept optional database_name (defaults to configured DB).

#[tauri::command]
pub async fn schema_get_roots(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
) -> Result<Vec<SchemaNode>, AppError>;

#[tauri::command]
pub async fn schema_get_children(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    node_id: NodeId,
) -> Result<Vec<SchemaNode>, AppError>;

#[tauri::command]
pub async fn schema_get_columns(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    node_id: NodeId,
) -> Result<Vec<ColumnMeta>, AppError>;

// Inline-edit metadata lookup — Phase 5A (implemented) ------------------------

#[tauri::command]
pub async fn schema_get_relation_info(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    schema: Option<String>,
    name: String,
) -> Result<RelationInfo, AppError>;

// Query execution — Phase 2 (implemented) -------------------------------------

#[tauri::command]
pub async fn query_execute(
    state: State<'_, AppState>,
    request: QueryRequest,
    on_event: Channel<QueryEvent>,
) -> Result<(), AppError>;

#[tauri::command]
pub async fn query_cancel(
    state: State<'_, AppState>,
    query_id: QueryId,
) -> Result<bool, AppError>;

// Safe inline cell editing — Phase 5A (implemented) ---------------------------

#[tauri::command]
pub async fn execute_batch_update(
    state: State<'_, AppState>,
    request: BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError>;

// Local query history — Phase 5C (implemented) --------------------------------

#[tauri::command]
pub fn history_list(
    state: State<'_, Arc<ConnectionManager>>,
    search: Option<String>,
    connection_id: Option<ConnectionId>,
    limit: Option<u32>,
) -> Result<Vec<QueryHistoryEntry>, AppError>;

#[tauri::command]
pub fn history_delete(
    state: State<'_, Arc<ConnectionManager>>,
    id: i64,
) -> Result<bool, AppError>;

#[tauri::command]
pub fn history_clear(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: Option<ConnectionId>,
) -> Result<u64, AppError>;

// Streaming export — Phase 5C (implemented) -----------------------------------

#[tauri::command]
pub async fn query_export(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    sql: String,
    format: ExportFormat,
    destination_path: String,
    query_id: QueryId,
) -> Result<QueryExportResult, AppError>;

// Workspace tabs + connection-independent workbooks ----------------------------

#[tauri::command]
pub fn workspace_load_tabs(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<WorkspaceTab>, AppError>;

#[tauri::command]
pub fn workspace_save_tabs(
    state: State<'_, Arc<ConnectionManager>>,
    tabs: Vec<WorkspaceTab>,
    active_tab_id: Option<String>,
) -> Result<(), AppError>;

#[tauri::command]
pub fn workbook_list(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<Workbook>, AppError>;

#[tauri::command]
pub fn workbook_list_queries(
    state: State<'_, Arc<ConnectionManager>>,
    workbook_id: String,
) -> Result<Vec<WorkbookQuery>, AppError>;

#[tauri::command]
pub fn workbook_create(
    state: State<'_, Arc<ConnectionManager>>,
    name: String,
) -> Result<Workbook, AppError>;

#[tauri::command]
pub fn workbook_rename(
    state: State<'_, Arc<ConnectionManager>>,
    workbook_id: String,
    name: String,
) -> Result<Workbook, AppError>;

#[tauri::command]
pub fn workbook_delete(
    state: State<'_, Arc<ConnectionManager>>,
    workbook_id: String,
) -> Result<bool, AppError>;

#[tauri::command]
pub fn workbook_save_query(
    state: State<'_, Arc<ConnectionManager>>,
    workbook_id: String,
    title: String,
    sql: String,
) -> Result<WorkbookQuery, AppError>;

#[tauri::command]
pub fn workbook_update_query(
    state: State<'_, Arc<ConnectionManager>>,
    query_id: String,
    title: Option<String>,
    sql: Option<String>,
) -> Result<WorkbookQuery, AppError>;

#[tauri::command]
pub fn workbook_delete_query(
    state: State<'_, Arc<ConnectionManager>>,
    query_id: String,
) -> Result<bool, AppError>;

#[tauri::command]
pub fn workbook_reorder_queries(
    state: State<'_, Arc<ConnectionManager>>,
    workbook_id: String,
    query_ids: Vec<String>,
) -> Result<(), AppError>;
```

### 5.1 Command behavior

| Command | Behavior |
|---|---|
| `list_connections` | Returns all saved non-secret `ConnectionConfig`s sorted by name (then id). No live-session or secret data. |
| `save_connection` | Creates or updates saved metadata. Empty `id` → generated UUID v4; non-empty must parse as UUID. If `password` is supplied for PostgreSQL it is stored in the Keychain keyed by that UUID; `password: null` preserves an existing saved password; SQLite with a password is `invalidRequest`. Returns the saved config (with generated id if applicable). |
| `delete_connection` | Idempotent. Closes an active session, removes saved metadata (persisting the JSON change), and deletes the Keychain credential. |
| `test_connection` | Tests an unsaved/saved config without registering a session or mutating metadata. `passwordOverride` wins; otherwise a stored Keychain password for `config.id` is used. SQLite probing never creates a missing file. Returns server version and latency, or structured `connectionFailed`. |
| `connect` | Connects a saved connection by id using saved metadata and its Keychain password (if any), then registers the live session. Already connected → returns existing `ConnectionInfo`. Concurrent connect for the same id → `connectionBusy`. SQLite honors `readOnly` / `createIfMissing`. |
| `disconnect` | Idempotent: closes every live `(connection_id, database)` session for id; saved metadata and credentials remain. No-op for unknown IDs. |
| `list_databases` | Lists selectable databases: PostgreSQL queries `pg_database` where `datistemplate = false AND datallowconn = true ORDER BY datname`; SQLite returns `["main"]`. Database switching uses a lazily opened/reused session keyed by `(connectionId, databaseName)`, never `USE <db>`. |
| `workspace_load_tabs` / `workspace_save_tabs` | Loads workspace tabs ordered by `sortOrder`, or atomically replaces all persisted tabs + active tab in `<app-config-dir>/workspace.db`. No result rows are stored. |
| `workbook_list` / `workbook_list_queries` / `workbook_create` / `workbook_rename` / `workbook_delete` / `workbook_save_query` / `workbook_update_query` / `workbook_delete_query` / `workbook_reorder_queries` | Connection-independent workbook CRUD and saved-query ordering in `workspace.db`. Deleting a workbook cascades to its saved queries. |
| `schema_get_roots` *(implemented)* | Returns root `SchemaNode`s with `parentId: null`. Schema operations serialize via a per-session `tokio::sync::Mutex` and return `connectionBusy` only when a user query is in flight. |
| `schema_get_children` *(implemented)* | Lazily loads immediate children of a node. Node must belong to `connection_id`; wrong kind/unknown ID → `invalidRequest` (or `schemaFailed` if the catalog query fails). Returns `connectionBusy` only if the session has an in-flight user query; concurrent schema operations wait on the session's schema mutex. |
| `schema_get_columns` *(implemented)* | Returns ordered `ColumnMeta` for a table/view/materialized-view node. Other node kinds → `invalidRequest`. Returns `connectionBusy` only if the session has an in-flight user query; concurrent schema operations wait on the session's schema mutex. |
| `schema_get_relation_info` *(implemented Phase 5A)* | Resolves a catalog relation by `schema` (optional for PostgreSQL search-path visibility; ignored/`main` for SQLite) and `name` with bound catalog parameters. Returns canonical `RelationInfo` with ordered columns and `primaryKey` flags, or `schemaFailed` if the relation does not exist. Returns `connectionBusy` only if the session has an in-flight user query; concurrent schema operations wait on the session's schema mutex. |
| `query_execute` *(implemented)* | Targets `request.databaseName` if set (lazily opening/reusing that database session), otherwise the connection's configured database; validates and accepts the request, then streams `QueryEvent`s over `on_event`. Returns `Ok(())` after sending the terminal event. **Pre-acceptance failures reject the invoke promise** with `AppError` and emit no events: invalid request (`invalidRequest`), unknown connection (`connectionNotFound`), another user query is already in flight (`connectionBusy`; a query arriving behind a brief schema lookup waits up to 5s before `connectionBusy`), duplicate active `queryId` (`invalidRequest`). SQL/decoder/runtime errors after acceptance are delivered as `QueryEvent::Failed` and the invoke still resolves `Ok(())` once that event is sent. |
| `query_cancel` *(implemented)* | Requests cancellation for the active query with `queryId`. Returns `true` if an active query was found (including if cancellation was already requested), `false` if no such active query exists (already finished/unknown). Idempotent and safe to race with normal completion. |
| `execute_batch_update` *(implemented Phase 5A)* | Validates `BatchUpdateRequest`, waits briefly (up to 5s) for an in-flight schema operation, then claims the session's single execution slot (busy with a query/update → `connectionBusy`), rejects read-only connections, and executes one parameterized `UPDATE` per staged row inside one transaction (`BEGIN`/`COMMIT` on PostgreSQL; `rusqlite::Transaction` on SQLite). Each `UPDATE` must affect **exactly 1 row**; 0 or >1 rows, any SQL error, or a commit failure rolls the entire transaction back and returns `AppError` (`queryFailed`). Returns `BatchUpdateResult { rowsUpdated: <decimal string> }`. |
| `history_list` *(implemented Phase 5C)* | Returns `QueryHistoryEntry` rows newest-first (`executed_at DESC, id DESC`) from `<app-config-dir>/history.db`. Optional `search` is a case-insensitive substring match over `sql` and `connection_name` (SQL LIKE wildcards escaped literally); optional `connectionId` filters by connection; optional `limit` defaults to 200 and clamps to `1..=5000`. |
| `history_delete` *(implemented Phase 5C)* | Deletes one history entry by numeric `id`; returns `true` if a row existed and was removed, `false` otherwise. |
| `history_clear` *(implemented Phase 5C)* | Deletes all history, or only rows for optional `connectionId`; returns the number of removed entries. |
| `query_export` *(implemented Phase 5C)* | Validates non-empty `queryId`, SQL, and destination path; waits briefly (up to 5s) behind an in-flight schema operation, then claims the same per-session single execution slot and registers `queryId` in `active_queries` (duplicate/active/busy → `invalidRequest`/`connectionBusy`) so `query_cancel(queryId)` cancels it. Streams rows from the live driver directly to a sibling temporary file via a 64 KiB buffered writer, with no `DEFAULT_ROW_CAP`/`MAX_ROW_CAP` limit, then atomically renames to `destinationPath` on success. CSV/JSON/JSONL formatting preserves `CellValue` precision (see §6.9). Cancellation returns `QueryExportResult { canceled: true, bytesWritten: 0 }`; both cancellation and errors remove the temporary/partial file. SQL/prepare/stream errors return `AppError` (`queryFailed`); file I/O errors return `storageFailed`. |

Tauri argument names on the JS side: `connectionId`, `databaseName`, `nodeId`, `queryId`, `request`, `onEvent`, `config`, `password`, `passwordOverride`, `format`, `destinationPath`, `search`, `limit`, `id`, `tabs`, `activeTabId`, `workbookId`, `queryId`, `queryIds`, `title`, `sql`. For optional fields, JS passes `null` when absent. `query_execute` uses `onEvent` (not camel-casing a channel payload); the event payload itself is the serialized `QueryEvent`.

Phase 5B adds no backend commands: the frontend wraps the extracted statement in driver-specific EXPLAIN syntax and sends it through the existing `query_execute` / `query_cancel` pipeline.

### 5.2 JavaScript wrapper shapes (`src/api/`)

```ts
import { Channel, invoke } from "@tauri-apps/api/core";

// Phase 1 connection wrappers
export const listConnections = () =>
  invoke<ConnectionConfig[]>("list_connections");

export const saveConnection = (config: ConnectionConfig, password: string | null) =>
  invoke<ConnectionConfig>("save_connection", { config, password });

export const deleteConnection = (connectionId: ConnectionId) =>
  invoke<void>("delete_connection", { connectionId });

export const testConnection = (config: ConnectionConfig, passwordOverride: string | null) =>
  invoke<ConnectionTestResult>("test_connection", { config, passwordOverride });

export const connect = (connectionId: ConnectionId) =>
  invoke<ConnectionInfo>("connect", { connectionId });

export const disconnect = (connectionId: ConnectionId) =>
  invoke<void>("disconnect", { connectionId });

// Planned Phase 2+ wrappers

export const schemaGetChildren = (connectionId: ConnectionId, nodeId: NodeId) =>
  invoke<SchemaNode[]>("schema_get_children", { connectionId, nodeId });

export async function queryExecute(
  request: QueryRequest,
  onEvent: (event: QueryEvent) => void,
): Promise<void> {
  const channel = new Channel<QueryEvent>();
  channel.onmessage = onEvent;
  await invoke<void>("query_execute", { request, onEvent: channel });
}

export const queryCancel = (queryId: QueryId) =>
  invoke<boolean>("query_cancel", { queryId });

// Phase 5A inline editing wrappers

export const schemaGetRelationInfo = (
  connectionId: ConnectionId,
  schema: string | null,
  name: string,
) => invoke<RelationInfo>("schema_get_relation_info", { connectionId, schema, name });

export const executeBatchUpdate = (request: BatchUpdateRequest) =>
  invoke<BatchUpdateResult>("execute_batch_update", { request });

// Phase 5C query history and streaming export wrappers

export const historyList = (options?: {
  search?: string | null;
  connectionId?: ConnectionId | null;
  limit?: number | null;
}) =>
  invoke<QueryHistoryEntry[]>("history_list", {
    search: options?.search?.trim() || null,
    connectionId: options?.connectionId ?? null,
    limit: options?.limit ?? null,
  });

export const historyDelete = (id: number) =>
  invoke<boolean>("history_delete", { id });

export const historyClear = (connectionId: ConnectionId | null = null) =>
  invoke<number>("history_clear", { connectionId });

// Uses @tauri-apps/plugin-dialog save(); the plugin is registered in Rust and
// the main-window capability grants "dialog:allow-save".
export async function chooseExportDestination(format: ExportFormat): Promise<string | null> {
  return save({
    title: "Export Query Results",
    defaultPath: `dbloon-export.${format}`,
    filters: [{ name: ..., extensions: [format] }],
    canCreateDirectories: true,
  });
}

export const queryExport = (args: {
  connectionId: ConnectionId;
  sql: string;
  format: ExportFormat;
  destinationPath: string;
  queryId: QueryId;
}) => invoke<QueryExportResult>("query_export", args);
```

`QueryBatch` is deliberately **not** sent as a JSON number array of rows; rows are `CellValue[][]`, so precision-safe encoding is enforced by construction on both sides.

## 6. Runtime architecture

### 6.1 Application state

```rust
pub struct AppState {
    /// Live connections. Lock is held only for map lookup/insert/remove.
    sessions: RwLock<HashMap<ConnectionId, Arc<SessionHandle>>>,
    /// Active query registry used by query_cancel. Never held across awaits.
    active_queries: Mutex<HashMap<QueryId, ActiveQuery>>,
}
```

- Locks are never held while awaiting I/O or sending on an IPC channel.
- Each session has a `busy_query: Mutex<Option<QueryId>>` enforcing **one in-flight user query/execution** and a `schema_lock: tokio::sync::Mutex<()>` serializing brief schema operations (`schema_get_*`, `list_databases`). User executions wait up to 5s for an in-flight schema operation before claiming `busy_query`; a second user execution while `busy_query` is held rejects immediately with `connectionBusy` (messages name the connection rather than its UUID).
- `ActiveQuery` stores the connection ID and a driver cancellation handle plus a shared "cancel requested" flag. It is inserted before execution starts and removed by an RAII cleanup guard on every exit path (success, error, cancellation, panic unwinding, dropped channel).
- Disconnect removes every `(connection_id, database)` session for that connection and triggers cancellation/shutdown. Application exit does the same for all sessions.
- `ConnectionManager.active` is keyed by `SessionKey { connection_id, database }`; synchronous operations (`start_query`) require the tab database session to exist, while async commands (`query_execute`, `schema_*`, `execute_batch_update`, `query_export`, `list_databases`) lazily open/reuse the requested database session if another session for the connection is already connected. A session's schema node registry is isolated per database, and `disconnect`/`delete_connection`/`shutdown` drain all sessions for the connection.

### 6.2 Per-connection actors

**PostgreSQL**

- `connect.rs` builds `tokio_postgres::Config`, constructs the TLS connector via `tls.rs`, calls `config.connect(tls)`, and spawns the `Connection` future that drives the socket. A fatal connection-future error marks the session closed and fails any in-flight operation.
- A per-connection async actor task owns the `tokio_postgres::Client` and processes mailbox messages serially: schema roots/children/columns, and query execution. Row results are streamed with `tokio_postgres`'s raw row stream (`prepare` + `query_raw`), not collected into a `Vec` first.
- The session stores the client's `CancelToken` and the TLS factory used for the session. `query_cancel` causes a server-side cancel through `CancelToken::cancel_query` using the *same TLS mode/connector*; the query future then receives SQLSTATE `57014` and is mapped to `Finished { canceled: true }` when our cancel flag was set, otherwise to `Failed`.
- Because only one query is in flight per connection, the connection-wide `CancelToken` always targets the right statement.

**SQLite**

- Opening `rusqlite::Connection` and all subsequent database work happen on a dedicated blocking worker task launched with `tokio::task::spawn_blocking`, receiving commands through a blocking mailbox. `connect` waits for the worker's startup acknowledgment (open flags, `busy_timeout`, version).
- Before/while the connection is constructed, the session obtains `InterruptHandle = connection.get_interrupt_handle()`. The handle is cloneable, `Send + Sync`, and stored for cancellation without needing the connection lock.
- Each execution installs a `progress_handler` (every ~1,000 VM instructions) that checks the query's `cancel_requested` atomic and returns `true` to abort when set. `query_cancel` sets the flag and calls `interrupt_handle.interrupt()`, covering both fast VM loops and long-running blocking operations. The race where cancellation arrives just before the first `step()` is closed because the progress handler checks the flag once stepping begins. `SQLITE_INTERRUPT` maps to `Finished { canceled: true }` only when our flag was set.
- Statements are stepped row by row and batches are sent as they fill; rows are never all buffered in memory first.
- SQLite read-only connections use `SQLITE_OPEN_READ_ONLY`; writable connections use `SQLITE_OPEN_READ_WRITE` plus `SQLITE_OPEN_CREATE` only when `createIfMissing` is true. No schema/data-changing PRAGMAs are issued implicitly.

### 6.3 Execution and streaming flow

1. `commands/query.rs` validates the request and resolves the session.
2. The session waits (bounded to 5s) for any brief in-flight schema operation, then claims its in-flight query slot (else `connectionBusy` if another user query is running), registers the `QueryId` in `active_queries` with driver cancel info, and starts the driver operation. The registry entry is guarded by RAII cleanup. On the frontend, `runQueryExecute`/`runQueryExplain` also await the per-`(connectionId, database)` schema queue (`waitForSchemaOperations`) before firing `query_execute`, so sidebar expansion/column and relation-info lookups do not overlap a user query.
3. The driver prepares exactly one SQL statement. Multiple statements, empty SQL, or parse errors fail the query (`invalidRequest` or `queryFailed` as appropriate) before execution.
4. Before executing a row-returning PostgreSQL statement, the decoder classifies every output OID: supported OIDs use strict decoders, and unrecognized OIDs (ranges, composites, extension types such as `citext`, `ltree`, `vector`) are decoded from PostgreSQL text-format output into `CellValue::Text`. Preparation and execution are never failed just because an OID is unknown. Column metadata is emitted in `Started`.
5. Execution begins. Decoded rows accumulate in `batching.rs`; when the batch reaches 256 rows or the soft 1 MiB estimated payload target (and at least one row is present), the batch is emitted via the internal bounded mpsc channel. The bridge task forwards it with `Channel::send`.
6. The query completes normally, is cancelled, hits the row cap, or errors. After emitting the terminal event, the driver releases the statement/connection state and the RAII guard removes the query ID and clears the session's busy slot.
7. On a `Channel::send` failure (webview gone/reloaded), the bridge drops the receiver and requests cancellation; the driver stops and cleans up, and the command returns an `internal` error rather than `Ok(())`. On normal completion, `query_bridge` only returns `Ok(())` after forwarding exactly one terminal `Finished`/`Failed` event and awaiting the driver task; if the driver task ends without a terminal event or panics, the bridge emits a synthetic `Failed` when possible and reports the driver error instead of silently returning `Ok(())`. Because Tauri `Channel` delivery can lag behind the `query_execute` invoke resolving on fast 1-row queries, frontend `queryExecute` waits for the terminal channel event (bounded grace period) after invoke resolution before treating the run as complete.

**Single-statement rule.** `QueryRequest.sql` must contain exactly one statement. PostgreSQL rejects extra statements through `prepare`. **SQLite must not rely on `prepare` alone:** after `rusqlite::Connection::prepare` succeeds, the backend explicitly checks the unconsumed SQL tail (using the remaining-statement check / `prepare` tail semantics) and rejects the request if any non-whitespace, non-comment SQL remains after the first statement. Trailing whitespace, semicolons, and SQL comments are allowed; a second statement is `invalidRequest`. The UI extracts the selected text or the statement at the cursor before calling the backend. Multi-statement scripts, `COPY`, and `LISTEN/NOTIFY` streaming are out of scope for this contract; transactions work by issuing individual `BEGIN` / statement / `COMMIT` requests on the same connection, which preserves session transaction state. A cancellation or error inside a transaction leaves transaction state to the database (e.g. PostgreSQL aborted transaction until `ROLLBACK`), and the UI surfaces that error without silently rolling back.

### 6.4 Row cap semantics

The cap limits **delivered rows**, but is detected correctly without under-reporting:

1. Fetch/step at most `rowCap` rows, sending them in batches.
2. Attempt to fetch/step one more row.
   - If none exists: the statement completed normally; `truncated: false`.
   - If an extra row exists: do not send it. Stop the statement by cancelling it upstream (PostgreSQL cancel / SQLite interrupt), drain/await the resulting abort, mark `truncated: true`, `rowsReturned = rowCap`, `rowsAffected: null`.

**The row cap aborts the statement; it does not merely hide remaining rows.** For `SELECT` this is harmless. For a mutating statement with `RETURNING` (e.g. `UPDATE ... RETURNING`), aborting means the statement does **not** complete/commit its remaining changes; the UI must show a warning when `truncated` is true on a non-read-only statement. If the statement naturally ends with exactly `rowCap` rows, it is not truncated and its changes commit normally. `MAX_ROW_CAP` is enforced in the backend; a requested cap above it is clamped and reported in `stats.rowCap`.

PostgreSQL cleanup: after row-cap cancellation, the driver waits for the row stream to terminate with the expected cancel error (or otherwise ensures the connection is idle). If the connection cannot be returned to a clean idle state, the session is closed and frontend receives the terminal event plus a connection-closed indication on the next operation — the driver never reuses a potentially desynchronized connection. SQLite similarly finalizes/reset the interrupted statement and only reports `truncated` once the statement has been aborted and the connection is usable.

Batching is bounded and respectful of memory: target 256 rows / 1 MiB per IPC message; a single row larger than the soft target is sent alone, uncapped, and never silently truncated. Row cap bounds total rows, not the byte size of an individual cell. The bridge uses a bounded internal queue (8 batches) between driver and IPC; Tauri's `Channel` has no awaitable consumer acknowledgment, so the definitive bound on unconsumed result data is the row cap plus this queue.

### 6.5 TLS (`tokio-postgres-rustls`)

`db/postgres/tls.rs` exposes a `PgTlsFactory` built from `SslMode` + optional PEM root certificate path and implements/provides the `MakeTlsConnect<TcpStream>` used both for connecting and for `CancelToken::cancel_query`:

| `SslMode` | Behavior |
|---|---|
| `disable` | Plaintext, no TLS connector (`NoTls`) |
| `prefer` | Negotiate TLS when the server offers it, otherwise plaintext; no certificate/hostname verification (libpq-style opportunistic mode) |
| `require` | TLS required, but certificate and hostname are not verified (explicitly documented as MITM-vulnerable; encryption only) |
| `verifyCa` | TLS required, certificate chain verified against system roots plus optional root PEM; hostname not checked |
| `verifyFull` | TLS required, certificate chain and hostname verified (rustls default verification) |

TLS is pluggable behind this factory so verification policy, root store, and client-certificate support can evolve without touching query/schema code. Passwords and TLS private-key material are never logged; `ConnectionConfig` debug/log output contains no secret. SQLite uses only local files via `rusqlite` bundled; no network filesystem assumptions are made.

### 6.6 Safe inline cell editing (Phase 5A)

**Editability gate (frontend + catalog metadata).** Inline editing is enabled only when all of the following hold; otherwise the grid renders a subtle `Read-only` indicator whose tooltip states the exact reason:

1. The executed statement is a **simple single-table `SELECT`**. `utils/editability.ts` conservatively tokenizes SQL (skipping strings, quoted identifiers, comments, and dollar-quoted bodies) and rejects CTEs (`WITH`), `DISTINCT`, `JOIN`s, comma/multi-table `FROM`s, derived tables/table functions, `GROUP BY`/`HAVING`/window clauses, `UNION`/`INTERSECT`/`EXCEPT`, aggregates, target-list subqueries/expressions, and literals in the target list. Target items must be `*`, `qualifier.*`, or simple (optionally aliased/qualified) column references; `WHERE`/`ORDER BY`/`LIMIT`/`OFFSET` are allowed.
2. The parsed relation resolves through `schema_get_relation_info` (cached per `(connectionId, databaseName, schema, relation)` in the schema queue; per-database schema refresh and disconnect invalidate it) to a **base table** (`kind = table`), not a view or materialized view.
3. The relation has a non-empty catalog **primary key**, and the result column mapping (by ordinal, including star expansion and aliases) contains every PK column exactly once. Result columns are mapped back to source table columns; duplicate source columns or a mapping length mismatch keep the grid read-only.

**Staged local edits.** Staged edits live in `QueryTab.edits` keyed by `originalRow:columnIndex` and are never sent to the database until commit. Each `StagedEdit` retains `{ original, value }` so staging the original value again or `Escape` / the cell or row revert button restores the committed value; `Discard` clears the tab's edits. Modified cells get an amber tint/border and rows show an amber row number with a revert action. Editing a cell with `bytes` is intentionally read-only in v1 (inspector still available). Double-click or `Enter` opens `InlineCellEditor` with a `NULL` toggle plus type-specific input: boolean toggle, signed 64-bit integer text input validated with `BigInt` (range `i64::MIN..=i64::MAX`, canonicalized), finite float input, exact decimal text input for `numeric`/`decimal`, raw JSON text input (validated without round-tripping through JS numbers), and plain text. `Cmd+S` (or `Review & Commit`) opens the preview modal only when staged edits exist.

**Preview and atomic commit.** `utils/edits.ts::buildUpdatePlan` groups staged edits by result row (assignments ordered by result-column index), keeps the original committed PK values for `WHERE` even if the PK cell itself is staged, and generates the exact SQL plus ordered bound parameters using the same quoting and placeholder style as Rust (`$1…` PostgreSQL, `?1…` SQLite). The review modal displays every generated `UPDATE` statement and its bound parameter list (with type/role), blocks Commit behind an explicit "I have reviewed…" checkbox, and shows a warning until reviewed. `execute_batch_update` re-validates the structured request in Rust and never interpolates cell values:

- **PostgreSQL:** `BEGIN` → one `client.execute` per row using a text-format `ToSql` parameter bound to the server-inferred column type (exact `int8`, `numeric`, `json`/`jsonb`, dates/enums/extensions via PostgreSQL text input; `NULL` as `IsNull::Yes`; `bytea` as `\x` hex) → verify affected rows == 1 → `COMMIT`; any error or 0/>1 rows triggers `ROLLBACK`.
- **SQLite:** `rusqlite::Transaction` → one prepared parameterized `execute` per row (`Null` → NULL, `Bool` → 0/1, `I64` → `i64`, `F64` → `f64`, `Text`/`Json` → text, `Bytes` → blob) → verify affected rows == 1 → `commit()`; any error or 0/>1 rows rolls back the whole transaction.
- On success the frontend applies the committed values to the local batch rows and clears staged edits/review state; errors keep staged edits intact for correction or discard. The connection slot is released on every exit path via an RAII guard.

### 6.7 EXPLAIN plan viewer (Phase 5B)

**Trigger and query wrapping.** The editor toolbar `Explain` button and `⌘⇧E` extract the active selection or statement at the cursor with `utils/sql.ts::extractStatement`, then call `useQueryExecution.explain`, which reuses `query_execute` / `query_cancel` (including cancellation and connection-busy handling) without adding Tauri commands. PostgreSQL runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) <sql>`; an `ANALYZE` toggle in the editor toolbar switches to plan-only `EXPLAIN (FORMAT JSON) <sql>` so mutating statements can be inspected without executing them. SQLite always runs `EXPLAIN QUERY PLAN <sql>`.

**Plan parsing (`utils/explain.ts`).** PostgreSQL JSON plans (`[{ "Plan": ... }]`, including nested `Plans`) are normalized into `ExplainNode`s with `nodeType`, relation/alias/index, startup/total cost, plan/actual rows, actual time, loops, shared buffer hits/reads, filter, raw JSON, and `children`. Inclusive node time is `actualTotalTime * loops`; exclusive self-time subtracts direct children's inclusive time. Self-time and self-cost percentages are relative to the root; nodes over 30% of root self-time or self-cost are marked high-cost/slow; estimated vs actual rows more than 10× apart are marked as row-estimate mismatches (with inclusive/self percentages and mismatch ratio exposed to the UI). SQLite `EXPLAIN QUERY PLAN` rows (`id`, `parent`, `detail`) are linked into a tree by parent ID and classified as `SCAN` (warning), `SEARCH` (index-backed), or other; relation/alias/index names are extracted from `detail` best-effort. Malformed or unexpected output falls back to displaying the raw plan text instead of failing the view.

**UI (`components/results/ExplainView.tsx`).** The bottom results pane shows a `Results | Explain` tab toggle whenever an explain run or plan is present; explain state and plans live on `QueryTab` separately from grid rows so running Explain preserves existing results. The compact collapsible tree renders badges for Seq Scan / SCAN TABLE (warning), Index Scan / SEARCH (positive), Slow/High cost, and row-estimate mismatch, plus per-node metrics. Selecting a node opens the detail inspector with costs/timing, buffers, filter/index conditions, index/relation metadata, and the node's raw JSON; the header shows driver/analyze mode, planning/execution durations, and expand/collapse-all controls. Explain errors use the existing error banner, and explain cancellation uses the existing cancel button/shortcut.

### 6.8 Local query history (Phase 5C)

`ConnectionManager::load` opens the app-private history database at `<app-config-dir>/history.db` (derived as a sibling of `connections.json`; it is never created inside a user's target database) and stores it behind a mutex; schema/index creation is idempotent. The `start_query` driver task records every accepted query after its terminal event with `status` = `success` / `canceled` / `truncated` / `failed`, `rows_returned`, `duration_ms`, connection id/name, driver, SQL, and `error_message` for failed runs (panel/channel-closed runs are not recorded). SQL longer than 100,000 UTF-8 bytes is truncated on a char boundary with a marker; error messages are capped at 8,000 bytes. Inserting a record prunes anything beyond the newest 5,000 entries (`executed_at DESC, id DESC`). History operations map SQLite failures to `storageFailed`. Query exports are not appended to query history.

Frontend `api/history.ts` wraps the three commands. `components/common/QuickSwitcher.tsx` opens history through a 100 ms debounced `history_list` search (limit 50), offers per-row delete and section `Clear`, and displays history with connection name, driver, timestamp, status/error, and collapsed SQL. `QueryHistoryEntry.executed_at` is Unix epoch milliseconds exposed as a JS number via the ts-rs large-int configuration.

### 6.9 Quick Switcher and streaming export (Phase 5C)

**`Cmd+K` Quick Switcher.** `App.tsx` toggles `components/common/QuickSwitcher.tsx` on `⌘K`/`Ctrl+K` (ignored while the connection dialog is open). The modal is keyboard-navigable: `↑`/`↓` wraps through the flattened result list, `Enter` opens the selected item, `Option+Enter` pastes into the active tab where applicable, and `Esc`/overlay click closes it. Three sections are searched case-insensitively with token matching (`utils/quickSwitcher.ts::matchesQuickQuery`); identifier quote characters (`"`, backticks, brackets) are ignored for matching so unquoted dotted names such as `budget.categories` match the displayed quoted form `"budget"."categories"`:

1. **Tables & Views** — flattened from the active connection's currently loaded per-database schema trees (`collectLoadedRelations`). Entries use quoted qualified names (schema/database qualifier); when more than one database tree is loaded for the connection, the label is prefixed with the database name (e.g. `"billing"."public"."invoices"`). `Enter`/click opens a new tab targeting the relation's database and runs `SELECT * FROM <qualified> LIMIT 100;`; `Option+Enter` inserts the quoted qualified name into the active editor (new tab if the active tab is running).
2. **Connections** — all saved configs with connected indicator; selecting switches the active connection and calls `connect` when not already connected.
3. **Query History** — backend search results; `Enter`/click opens a new tab populated with the entry's SQL (using its saved connection when still present, otherwise the active connection); `Option+Enter` pastes the SQL into the active tab. History rows also expose delete and clear controls.

**Streaming export.** `tauri-plugin-dialog` is registered in `lib.rs` and the main-window capability grants `dialog:allow-save`. The results toolbar (`ResultsGrid`) adds an `Export…` menu (CSV / JSON / JSON Lines). Selecting a format opens the native save dialog through `chooseExportDestination`, generates a fresh client-side `queryId`, starts `query_export`, and tracks lifecycle state in `QueryTab.exportState` (`running`, `canceling`, `error`, `result`). While running the toolbar shows a spinner + `Exporting …` + `Cancel`, which calls `query_cancel(queryId)`; completion shows exported rows/filename, cancel status, or the error, with dismiss controls.

Backend `ConnectionManager::export_query` reuses the query-slot/active-query registry (`begin_query_slot`), so exports are mutually exclusive with queries/schema/updates on a connection and `query_cancel(query_id)` works through the existing cancellation handles. `db/export.rs::ExportFormatter` formats one row at a time into a reusable byte buffer; CSV/JSON/JSONL semantics are:

- **CSV:** header row of column names; `NULL` is an empty unquoted field; empty strings are quoted `""` to stay distinct from `NULL`; fields containing comma, quote, CR, or LF are double-quoted with `"` escaped as `""`; `i64` exact decimal digits, `f64` Display text, `bool` `true`/`false`, `json` raw JSON text (CSV-escaped), `bytes` base64.
- **JSON:** compact array of row objects keyed by column names; `NULL` → `null`; `i64` written as an exact unquoted decimal JSON number token (canonical values only, otherwise JSON string); `json` embedded as raw JSON text (blank becomes `null`); `bytes` as base64 JSON string; strings fully JSON-escaped; ends with a trailing newline. Empty results serialize as `[]\n`.
- **JSONL:** one compact row object per line (same field encoding), newline-terminated.

SQLite (`db/sqlite/export.rs`) runs the prepare/step loop under `spawn_blocking`, installs the same progress-handler cancellation guard, decodes rows with `decode_row`, and writes through `std::io::BufWriter` (64 KiB). PostgreSQL (`db/postgres/export.rs`) streams via `query_raw` (binary decoders) or `simple_query_raw` (text decoders, same OID classification as normal queries) and writes through `tokio::io::BufWriter` (64 KiB), draining/cancelling like the query path; no full result set is buffered and no row cap is applied. Both drivers write to a hidden sibling temp file `.<name>.dbloon-export-<pid>-<counter>.tmp` so the destination is only replaced on success via `rename`; `TempExportGuard` plus driver cleanup remove the temp file on error or cancellation. `QueryExportResult.bytes_written` counts bytes written to the final file (0 on cancellation). File I/O failures map to `storageFailed`; SQL/decoder failures use the existing `queryFailed` mapping.

## 7. Data-safety invariants to test

- `CellValue` serialization tests: `INT8::MAX`/`MIN`, arbitrary-precision `NUMERIC`, SQLite `i64::MAX`/`MIN` must appear as JSON **strings** inside tagged cells, never JSON numbers.
- `F64` serialization rejects/reroutes non-finite values to `Text`; `Json` is passed through as raw text; `Bytes` round-trips base64.
- TypeScript wrappers compile against the checked-in generated bindings; `utils/cell.ts` never calls `Number()` on `I64`, `rowsAffected`, or `Json` numeric fields.
- Unrecognized PostgreSQL OID test: a query selecting an extension type (e.g. `citext`, `ltree`, or `vector` when installed) returns `CellValue::Text` rather than failing at `prepare`; supported types still use strict decoders.
- SQLite single-statement test: `SELECT 1; SELECT 2` is rejected as `invalidRequest` even though `prepare` would accept the first statement; `SELECT 1; -- trailing comment` and a trailing semicolon are accepted.
- Frontend numeric test: sorting `I64` values uses `BigInt`, not string/`Number`, and values beyond `Number.MAX_SAFE_INTEGER` retain their order and exact display.
- Cancellation tests: long `pg_sleep` query cancels via `CancelToken`; SQLite long recursive query cancels via `InterruptHandle`/progress handler; cancelled query yields `Finished { canceled: true }` and later queries on the same connection still work if the connection remained healthy.
- Row-cap tests: result with exactly cap rows is not truncated; cap + 1 rows yields `truncated: true`, no extra row, and a clean connection for the next query; PostgreSQL mutating `RETURNING` statement aborted at cap does not leave partial changes.
- Streaming tests: `started` precedes batches, batch indices are contiguous, no empty batches, exactly one terminal event; webview channel drop cancels and cleans up.
- Concurrent user execute on one connection returns `connectionBusy` (identifying the connection by name); concurrent schema lookups serialize cleanly without `connectionBusy`; a query arriving behind a brief schema operation waits for it; `query_cancel` is idempotent and returns `false` after completion; disconnect during a query cleans up both registry and session.
- Batch-update tests: SQLite integration tests cover multi-row atomic commit, rollback when a stale/missing PK matches 0 rows or a non-unique WHERE matches >1 rows (leaving earlier statements unapplied and the connection usable), and exact `i64::MAX`/`i64::MIN` round-tripping; generated preview SQL matches backend quoting/placeholder/parameter ordering.
- Editability tests: single-table SELECT + full PK detection, rejection of JOIN/GROUP BY/DISTINCT/UNION/CTE/aggregate/target-list subquery queries, composite PK coverage, view/no-PK read-only reasons, alias/star mapping, and SQLite case-insensitive catalog matching.
- Staged-edit tests: edit add/overwrite/revert/discard/row-revert, BigInt integer validation, raw JSON/decimal preservation, and per-row diff/SQL preview parameter ordering.
- Explain parser tests: EXPLAIN SQL wrapping (ANALYZE/BUFFERS vs plan-only PostgreSQL, SQLite EXPLAIN QUERY PLAN); PostgreSQL JSON tree normalization including complete self-time/time% and >10× row-mismatch flags; SQLite `id`/`parent` tree reconstruction and SCAN/SEARCH classification; malformed input fallback to raw plan text; explain state retained separately from grid results.
- Query-history tests: `history.db` insert/list newest-first ordering, case-insensitive substring search with literal `%`/`_` escaping, connection filter, limit clamping, retention pruning beyond the cap, large-SQL truncation, delete/clear, and automatic recording of `query_execute` success/failure outcomes in the app config directory.
- Streaming-export tests: SQLite CSV/JSON/JSONL output preserves `i64::MAX`/`i64::MIN` as exact decimal digits, `NULL` as empty unquoted CSV / JSON `null`, distinguishes empty strings from `NULL`, quotes/escapes commas/quotes/newlines, embeds raw JSON and base64 bytes, streams past `DEFAULT_ROW_CAP` without buffering the full result, cleans up partial temp files on runtime SQL errors and cancellation, and releases the connection slot; formatter/temp-guard unit tests cover JSON/JSONL/CSV edge cases.
- Sidebar multi-database schema tests: per-`(connectionId, databaseName)` tree/column/relation-info cache isolation, instant switching back to cached trees without refetching, per-database search isolation, persisted `selectedDatabaseByConnection`, and database-qualified Quick Switcher relation labels.
- Quick-switcher and export UI tests: loaded relation flattening with quoted qualified names, token matching, relation SELECT/paste snippets, export hook success/dialog-cancel/failure/cancel flows, and export status lifecycle in the queries store.
- Full-table export tests: export SELECT builder quoting of schema/table/columns (including embedded quotes), column subsets, optional WHERE/ORDER BY/LIMIT appending and keyword stripping, semicolon/invalid-limit rejection, blank-limit all-rows behavior, and table-export hook success/failure/cancel tracking.
- Copy-As SQL tests: lossless literal encoding (`i64::MAX`/`i64::MIN` exact decimals, raw `json`, `''` escaping, PostgreSQL vs SQLite `bool`/`bytes`), schema-qualified/placeholder table names, single-row and multi-row `INSERT`, primary-key and fallback `UPDATE`, exact-row `WHERE` with `IS NULL` and `OR`, and deduplicated `IN (...)` with `NULL` handling.
- Phase 5D macOS polish tests: menu action id ↔ serialization round-trips, menu event payload parsing, keyboard-to-action mapping, per-action duplicate suppression, window geometry clamping/recentering for disconnected monitors and corrupt-state rejection, and `ConnectionManager::shutdown` cancelling an active query and closing all sessions idempotently.

### 6.10 Native macOS polish and release packaging (Phase 5D)

**Native menu bar (`src-tauri/src/menu.rs`).** `lib.rs` installs a macOS menu bar with the `dbloon` app menu (About, Services, Hide dbloon, Hide Others, Show All, Quit dbloon), `File` (New Tab `Cmd+T`, Close Tab `Cmd+W`, New Connection… `Cmd+N`, Export Results…), `Edit` (native Undo/Redo/Cut/Copy/Paste/Select All predefined items so shortcut handling works inside WKWebView), `Query` (Run `Cmd+Enter`, Cancel `Cmd+.`, Explain `Cmd+Shift+E`, Commit Staged Edits `Cmd+S`), and `View` (Quick Switcher `Cmd+K`, Toggle Sidebar `Cmd+B`). Custom items have stable kebab-case ids matching the serde-serialized `MenuAction` enum; `Builder::on_menu_event` forwards them through `app.emit("menu-action", action)` to the frontend. Predefined app/edit items stay native and are not emitted as actions.

**Frontend action routing (`src/utils/appActions.ts`, `App.tsx`).** `listenForMenuActions` subscribes to `menu-action` events (no-op outside Tauri), parses/validates payloads, and dispatches the same shared action handlers used by the existing window keyboard listener. `actionForKeyboardEvent` maps the remaining macOS shortcuts to the same action union. A per-action 100 ms `createActionGate` dedupes the case where AppKit delivers both a menu action and a DOM keydown, and `SqlEditor` uses a local gate between its CodeMirror `Mod-Enter` keybinding and the `RUN_REQUEST_EVENT` menu action so Run never fires twice. Actions call existing store behavior: New Tab / Close Tab / New Connection / Quick Switcher / Commit Staged Edits / Cancel Query; Export Results dispatches `EXPORT_REQUEST_EVENT` which opens the active results-toolbar Export… format menu; Toggle Sidebar dispatches `TOGGLE_SIDEBAR_EVENT` which hides/shows the sidebar in `AppShell`; Run/Explain dispatch DOM events consumed by the mounted `SqlEditor`. Because native Edit > Copy intercepts `Cmd+C` at the AppKit menu level, `ResultsGrid` also listens for the DOM `copy` event when the grid itself has focus and writes the selected cells as TSV through `clipboardData` (the existing `Cmd+C` keydown handler remains for browser/test environments).

**Window state persistence (`src-tauri/src/window_state.rs`).** Instead of an extra plugin, the main window's last normal geometry and maximized state are stored in `<app-config-dir>/window-state.json` (`version: 1`, logical `x`/`y`/`width`/`height`, `maximized`). `WindowStateTracker` is managed by Tauri and updated from `WindowEvent::Moved`/`Resized`/`ScaleFactorChanged`; maximized/fullscreen/minimized events do not overwrite the last normal bounds. State is written atomically (temp file + rename) on `CloseRequested` and on `RunEvent::ExitRequested`. On startup `restore` clamps the saved geometry to currently available monitor work areas (primary monitor first), clamps size to the work area with 900×600 minimums, and centers the window on the primary monitor when the saved monitor is disconnected/off-screen. Corrupt, invalid, or wrong-version JSON is ignored and defaults to the configured centered 1280×800 window.

**Graceful shutdown.** `ConnectionManager::shutdown` drains the active-query registry and requests synchronous cancellation for every in-flight query/export (`InterruptHandle` for SQLite, spawned TLS-aware cancel for PostgreSQL), then drains live sessions, marks them unhealthy, and closes them (aborting the PostgreSQL connection task / dropping SQLite handles). It is called on main-window `CloseRequested` and again on `RunEvent::ExitRequested`/`Exit`, and is idempotent so the close → exit event sequence is safe. Closing the window or quitting therefore cancels in-flight work before active DB sessions are dropped.

**Release packaging.** `tauri.conf.json` enables bundles (`active: true`, targets `app` and `dmg`), sets `macOS.minimumSystemVersion` to `11.0`, category `public.app-category.developer-tools`, product/copyright/description metadata, and the generated icon set (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns` from the 512 px `icon.png`). `PACKAGING.md` documents release/debug build commands, ad-hoc vs Developer ID signing, notarization environment/API-key flows, manual `notarytool`/`stapler` fallback, Gatekeeper troubleshooting, and the exact verified `.app`/`.dmg` bundle output. The existing `com.dbloon.app` identifier is retained for app-config/Keychain-service data compatibility (Tauri's `.app` suffix warning is documented).

### 6.11 Full table export (Phase 5E)

**Schema tree entry points (`components/schema/SchemaTree.tsx`).** `table`, `view`, and `materializedView` nodes expose an `Export Table Data…` quick-action icon on hover and the same action in a right-click context menu (alongside the existing `Query SELECT * LIMIT 100` action). Context-menu coordinates are viewport-clamped and dismissed on outside click, `Esc`, resize, or scroll. The tree resolves the relation's schema/database qualifier via `stores/schemaTree.ts::resolveNodeQualifiedParts` and opens `components/schema/ExportTableModal.tsx`.

**Export modal (`ExportTableModal.tsx`).** Opening the modal loads ordered column metadata through the cached, per-connection-serially-queued `schema_get_relation_info` call (canonicalizing PostgreSQL schema/name and accepting `main` for SQLite) and shows structured errors with Retry on failure. Controls: format picker `CSV` (default) / `JSON` / `JSONL`; column selector with all columns checked by default plus All/None; optional `WHERE`, `ORDER BY`, and `LIMIT` inputs (blank by default). `utils/exportTable.ts::buildTableExportQuery` builds the previewed single-table SELECT using `utils/sql.ts::quoteIdentifier`/`quoteQualifiedName`, strips optional leading `WHERE`/`ORDER BY`/`LIMIT` keywords, appends clauses on separate lines, omits blank clauses (so a blank limit exports all rows with no cap), and rejects empty column selection, top-level semicolons, incomplete clauses, unclosed block comments, and non-numeric limits inline. Clicking `Export…` opens the native save dialog via `api/export.ts::chooseExportDestination` with default filename `<table_name>.<ext>`, generates a fresh client-side UUID `queryId`, starts the existing streaming `query_export` command through `hooks/useTableExport.ts::runTableExport`, and closes the modal.

**Progress, cancellation, and toasts (`stores/tableExports.ts`, `TableExportToasts.tsx`).** `runTableExport` records a job in the table-exports store and posts progress to `query_export`; the global toast stack (rendered by `App.tsx`) shows the table name, format, live elapsed time, and a `Cancel` button wired to `query_cancel(queryId)`. Success shows a subtle auto-dismissing toast with the exported row count and saved filename; cancellation shows a warning toast; failures show the structured `AppError` code/message/SQLSTATE/detail/hint inline in a dismissible toast. No `alert()` is used. The backend `query_export` path is reused unchanged: it imposes no `DEFAULT_ROW_CAP`/`MAX_ROW_CAP`, streams PostgreSQL and SQLite rows directly to the sibling temp file with 64 KiB buffering, emits CSV headers with RFC 4180 quoting/escaping and empty unquoted `NULL` fields, and preserves exact `i64`/`numeric` digits via `CellValue` formatting.



### 6.12 Copy-As SQL actions

**Pure formatters (`utils/copySql.ts`).** Dialect-aware helpers encode `CellValue` into lossless SQL literals (`NULL`; `TRUE`/`FALSE` for PostgreSQL vs `1`/`0` for SQLite; exact unquoted `i64` decimal strings without `Number()`; finite `f64`; single-quoted text and raw `json` with `''` escaping; `'\x...'::bytea` for PostgreSQL vs `X'...'` for SQLite from base64 bytes) and generate SQL `INSERT` (single-row statements per line), multi-row batch `INSERT`, `UPDATE` (primary-key `WHERE` when known, otherwise a commented fallback over non-selected or all columns), exact-row `WHERE` predicates (`IS NULL` for `NULL`, `OR` across rows), and deduplicated single-column `IN (...)` lists (parenthesized `("col" IN (...) OR "col" IS NULL)` when `NULL` is present, otherwise bare `"col" IN (...)`). Table names are double-quoted and schema-qualified from canonical relation metadata when available, otherwise falling back to `"table_name"`; identifiers escape embedded double quotes.

**Grid UI (`components/results/ResultsGrid.tsx`, `hooks/useEditability.ts`).** The grid exposes a right-click context menu on cells and a compact toolbar **Copy ▾** menu with `Copy (TSV)` (`⌘C`), `Copy as CSV`, `Copy as JSON`, and SQL actions: `Copy as SQL INSERT`, `Copy as SQL INSERT (multi-row)`, `Copy as SQL UPDATE`, `Copy as SQL WHERE`, and `Copy as SQL IN (...)` (enabled only for a single-column selection). Copy actions use the current selection (respecting sort order and staged edits), map result columns back to source table columns and PK metadata from editability lookup, show a brief non-blocking confirmation toast (for example `Copied 12 rows as SQL INSERT`), and never round-trip `i64`/`json` values through JS numbers.

### 6.13 Schema sidebar multi-database inspection

**Sidebar database switcher (`components/layout/Sidebar.tsx`, `components/schema/SchemaTree.tsx`).** For connected PostgreSQL connections the Schema pane renders a compact database selector above `Filter schema…`, populated from `list_databases(connectionId)` through `hooks/useDatabases.ts` (the hook also exposes the raw backend list so a persisted selection that disappears on the server can fall back to the configured database or the first available DB). SQLite always shows a disabled static `main` option. The sidebar status line shows the currently inspected database (`PostgreSQL <version> · <selected_db>` / `SQLite <version> · main`), and the existing Refresh button refreshes both the database list and the selected database's schema tree (or the list retry action does the same). The selection is tracked in `stores/schemaTree.ts::selectedDatabaseByConnection` (defaulting to the connection's configured database, or `main` for SQLite) and persisted best-effort to webview `localStorage` under `dbloon.selectedDatabaseByConnection.v1`.

**Per-`(connectionId, databaseName)` frontend cache (`stores/schemaTree.ts`).** Cached schema trees, expanded node state, per-relation column metadata, per-node column errors, and search filters live in `trees[schemaTreeKey(connectionId, databaseName)]` where the key is `connectionId + "\0" + databaseName`. Schema requests and epochs are queued per cache key, matching the backend's per-session single-schema-operation rule, and `relationInfoCache` keys include the database name (`(connectionId, databaseName, schema, relation)`). Switching the sidebar database selects that tree immediately: unloaded databases request `schema_get_roots(connectionId, database)` for that pair; cached databases render instantly without refetching. Each database keeps its own search filter, so switching clears an inapplicable filter (new trees start empty) or re-applies the cached tree's own filter cleanly. `refresh(connectionId, database)` resets and reloads only that database's tree and invalidates only its relation-info cache; `clearConnection(connectionId)` removes all cached trees and relation metadata for the connection while retaining the persisted database selection for reconnect.

**Cross-feature targeting.** The sidebar-selected database (`utils/databaseSelection.ts::selectedSidebarDatabase`) is the target for sidebar relation actions: double-click/quick-preview runs `SELECT * FROM … LIMIT 100` in a new tab with that `databaseName`, and `Export Table Data…` passes it through the modal to `schema_get_relation_info` / `query_export`. `Cmd+T` (and the New Query buttons) default new tabs to the sidebar-selected database. The Quick Switcher flattens all loaded database trees for the active connection, prefixes relation labels with the database when multiple databases are loaded, and opens a relation in its own database. SQL editor autocomplete looks up the cached tree for the active tab's `(connectionId, databaseName)` (resolved to the configured default / `main` when unset) and lazily loads that pair's roots when needed, so metadata from one tab database never leaks into another. On the Rust side, `disconnect`/`delete_connection`/`shutdown` close every lazy `(connection_id, database)` session for the connection and clear each session's schema node registry (`NodeRegistry::clear`) before dropping the session.

## 8. Out of scope for this initial contract

- Keychain migration/export and saved SQL files (connection create/edit/delete/test UI is implemented in Phase 4; the Phase 1 backend persists non-secret metadata as JSON and saves passwords in the macOS Keychain). Query history is local-only (no sync, export of history, or saved-query library), and the Quick Switcher searches only the currently loaded schema trees and local recent history.
- Multi-statement script execution, parser-based statement splitting, and arbitrary user-supplied parameter binding from the editor UI. Phase 5A implements only safe inline cell edits for simple single-table `SELECT`s (no row insert/delete, no binary-cell editing, and no free-form DML builder). Phase 5B implements EXPLAIN viewing through the existing single-statement query pipeline (PostgreSQL JSON plans and SQLite EXPLAIN QUERY PLAN); server-side plan management, plan comparison/diffing, and cost-model rewriting remain out of scope.
- Binary-format decoding of PostgreSQL types outside the strict decoder set (these use the text-format fallback to `CellValue::Text` in v1).
- SQLite attached databases, WAL checkpoint management, and non-local filesystems. Cross-platform packaging and auto-update infrastructure are out of scope; macOS `.app`/`.dmg` packaging, signing, and notarization are documented in `PACKAGING.md` (Phase 5D).
- Streaming `COPY`, notices/listeners, and server-side cursors. Phase 5C streaming export is client-side CSV/JSON/JSONL only (no scheduled/background export queue or resumable downloads).

## 9. Approval and phase status

- Architecture approved with amendments: unrecognized PostgreSQL result OIDs use text-format output to `CellValue::Text`; SQLite single-statement enforcement explicitly checks the prepared statement's trailing SQL; frontend `I64` comparisons/sorts use `BigInt`.
- **Phase 1 implemented:** Tauri v2 Rust backend scaffold, `ConnectionManager` managed state, non-secret metadata persistence (`connections.json` under the app config directory), macOS Keychain password storage via `keyring` keyed by connection UUID, SQLite/PostgreSQL test and connect/disconnect, structured errors, shared models with checked-in `ts-rs` bindings, and serialization/connect unit tests.
- **Phase 2 implemented:** `query_execute` / `query_cancel`, streaming `QueryEvent` batches via `ipc/query_bridge.rs`, per-connection single in-flight query slot with RAII cleanup, PostgreSQL binary/OID decoders with text fallback, SQLite `ValueRef` decoding and cancellation, row caps, and SQLite integration tests.
- **Phase 3 implemented:** `schema_get_roots` / `schema_get_children` / `schema_get_columns` registered in `lib.rs`; opaque per-session `NodeId` ↔ `NodeKey` registry (`db/schema.rs`) stored on the active session and discarded on disconnect; `pg_catalog` introspection (`db/postgres/schema.rs`) with bound parameters; `sqlite_master` / `PRAGMA` introspection (`db/sqlite/schema.rs`) executed through `spawn_blocking` on the existing session connection; integration tests cover the SQLite tree, columns, stable IDs, validation errors, stale relations, unknown connections, and `connectionBusy`.
- **Phase 3 deviations/notes:** schema operations are serialized through a per-session async schema mutex (queries wait up to 5s behind an in-flight schema lookup) and reject with `connectionBusy` only when a user query is running; the node registry lives directly on `ActiveSession` in `state.rs` rather than in separate driver actor tasks. SQLite intentionally exposes Columns, Indexes, and Triggers folders (no Constraints folder), and the `PRAGMA foreign_key_list` helper is available for safe quoted-identifier FK metadata without adding a tree node kind.
- **Phase 4 implemented:** React + TypeScript + Vite frontend (Tailwind v4 dark-by-default tokens honoring `prefers-color-scheme`, macOS-style compact layout); typed `api/` wrappers (`invoke.ts` AppError normalization, connection/schema/query wrappers, per-execution `Channel<QueryEvent>` lifecycle); lossless `utils/cell.ts` and `utils/sql.ts` with Vitest unit tests (BigInt `i64` sorting, NULL vs `""`, TSV/CSV/JSON escaping and raw JSON embedding, identifier quoting, cursor/selection statement extraction across strings/comments/`$$`/`$tag$` bodies, read-only classifier); Zustand stores for saved/live connections and dialog state (passwords only in ephemeral dialog/local call arguments), lazy schema tree with per-relation column cache, search filtering, and autocomplete schema; multi-tab query state with client-generated UUID v4 `queryId`, streamed batches, stats, and errors; resizable 3-pane shell; connection selector + New/Edit/Delete/Test/Connect/Disconnect UI; searchable schema tree with double-click/quick-action `SELECT * FROM … LIMIT 100`; CodeMirror 6 editor with `@codemirror/lang-sql` schema autocomplete and ⌘↵/⌘./⌘T/⌘W shortcuts; TanStack Virtual results grid with sticky typed headers, resizable/sortable columns, cell/row selection, TSV/CSV/JSON clipboard copy, NULL vs empty-string styling, raw-value inspector drawer, status bar (duration, rows, raw `rowsAffected` string, canceled/truncated warnings), and inline structured error banner.
- **Phase 4 deviations/notes:** schema RPCs are serialized through a per-connection client queue because the backend allows only one schema operation at a time (`connectionBusy`); relation columns are fetched when a relation is expanded and cached for autocomplete; the results grid virtualizes rows only (all columns render, with drag-resizable widths); each query tab remounts its CodeMirror instance on tab switch (SQL persists in the store; undo history is per mounted tab); schema-tree loading/autocomplete helpers live in the Zustand store and `SchemaTree` component rather than a separate `useSchemaTree` hook; JSON clipboard serialization emits `i64` values as exact decimal JSON number tokens without `Number()` and embeds `json` cells as raw text; CSS defaults to dark tokens and switches to light tokens via `prefers-color-scheme`.
- **Phase 5A implemented:** safe inline cell editing. Backend adds `RelationInfo` / `BatchUpdateRequest` models (ts-rs bindings regenerated), `schema_get_relation_info` with bound catalog lookups (PostgreSQL `pg_class`/`pg_attribute` via `pg_table_is_visible` or explicit schema; SQLite `sqlite_master` + `PRAGMA table_info` with `main` validation), shared `db/update.rs` validation/SQL builder, and `execute_batch_update` on `ConnectionManager` with a claimed single execution slot. PostgreSQL executes parameterized updates in one transaction using text-format bound parameters for server-inferred column types (exact `int8`/`numeric`/`json`/`null`/`bytea`); SQLite uses `rusqlite::Transaction` with bound `CellValue` parameters; both verify exactly 1 affected row per statement and roll back the entire batch on 0/>1 rows or any error. New SQLite integration tests cover multi-row atomic commit, rollback on stale PK/multi-match, relation metadata, and `i64` extremes; unit tests cover request validation and SQL generation (`cargo test`: 54 passing). Frontend adds `utils/editability.ts` (conservative single-table SELECT analyzer + PK/column mapping), `utils/edits.ts` (staged edit map operations, editor value validation, per-row update plan and exact SQL/parameter preview), `useTabEditability` with a shared per-connection relation-info cache, `QueryTab.edits`/`reviewOpen` Zustand actions, inline cell editor (`NULL` toggle, bool toggle, text/integer/float/decimal/raw JSON inputs; `bytes` read-only), amber modified-cell styling with cell/row revert and `Escape`/`Discard`, read-only toolbar tooltip reason, and `CommitReviewModal` with explicit review checkbox, warning banner, SQL+parameter diff, error display, and `Cmd+S` shortcut; on success committed values are applied to the grid and staged edits cleared (`vitest`: 48 passing). Phase 5A deviations/notes: editability parsing intentionally accepts only `*`/`qualifier.*`/simple column target items (expressions and aggregates are read-only); `numeric`/`decimal` cells are edited as exact raw decimal text rather than JS numbers; SQLite identifier matching is case-insensitive; the preview modal shows the exact parameterized SQL plus typed bound parameters rather than inlining literals; committed values are refreshed in the grid locally from the staged edits (the SELECT is not automatically re-executed); `schema_get_relation_info` is serialized through the existing per-connection schema queue/cache and invalidated on schema refresh/disconnect.
- **Phase 5B implemented:** EXPLAIN ANALYZE visual plan viewer. Frontend adds `utils/explain.ts` (driver-specific EXPLAIN wrapping, PostgreSQL JSON plan normalization with self-time/time%/cost% and >10× row-estimate mismatch flags, SQLite `EXPLAIN QUERY PLAN` parent-link tree reconstruction with best-effort relation/alias/index parsing, malformed-output fallback to raw text), `components/results/ExplainView.tsx` (compact collapsible tree with Seq Scan/SCAN TABLE warning, Index Scan/SEARCH positive, Slow/High-cost, and row-mismatch badges; node detail inspector with buffers, filters/conditions, index/relation metadata, and raw JSON; expand/collapse-all; summary header), and Results | Explain tabs in `ResultsPane`. Editor adds an `Explain` toolbar button, PostgreSQL plan-only `ANALYZE` toggle, and `⌘⇧E` shortcut; explain runs reuse `query_execute`/`query_cancel` with cancellation and store explain state separately from grid results (`QueryTab.explain`/`resultView`/`runKind`/`explainAnalyze`). Unit tests cover SQL wrapping, PostgreSQL JSON normalization/self-time/mismatch/fallbacks, SQLite tree reconstruction, query-result parsing, and store explain lifecycle (`vitest`: 61 passing); `npx tsc --noEmit` and `npm run build` pass. Phase 5B deviations/notes: no Rust/IPC changes; the ANALYZE toggle applies to PostgreSQL only (SQLite `EXPLAIN QUERY PLAN` never executes the statement); SQLite has no runtime cost/buffer metrics so the inspector shows the full plan detail and raw JSON; if an unexpected plan shape is returned, the raw output is shown with a parse warning rather than an error.
- **Phase 5B bug fix (Explain terminal-event race):** fast 1-row `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` runs could resolve the `query_execute` invoke before the buffered `Channel` `finished` event reached the webview, causing the hooks to synthesize a false `INTERNAL: Query ended without a terminal event.` error. Frontend `api/query.ts::queryExecute` now waits for the terminal channel event (1s bounded grace) after invoke resolution before resolving; `useQueryExecution.ts` exposes testable `runQueryExecute`/`runQueryExplain` functions and both rely on that terminal wait. Backend `ipc/query_bridge.rs` now tracks the forwarded terminal event, awaits the driver task, emits a synthetic `Failed` when a driver exits without a terminal event, and returns an `internal` error on channel-send failures or driver-task join errors instead of returning `Ok(())`. PostgreSQL JSON OID `114` decoding is covered in both binary and text paths (`db/postgres/value.rs`), plus new bridge tests for fast single-row results, missing terminal events, channel-send failures, and aborted drivers; frontend test covers `runQueryExplain` with `finished` delivered after invoke resolution. Verification: `cargo check --all-targets`, `cargo test` (60 passing), `npx tsc --noEmit`, `npx vitest run` (62 passing), and `npm run build` all pass.
- **Phase 5C implemented:** local query history, `Cmd+K` Quick Switcher, and streaming CSV/JSON/JSONL export. Backend adds `models/history.rs` (`QueryHistoryEntry`, `HistoryStatus`) and `models/export.rs` (`ExportFormat`, `QueryExportResult`) with ts-rs bindings; `history.rs` maintains app-private `<app-config-dir>/history.db` (`query_history` schema, automatic recording from `start_query` including failed/canceled/truncated outcomes, 100 KB SQL cap, 8,000-byte error cap, 5,000-entry oldest-first prune on insert, search/filter/limit list, delete, clear); `commands/history.rs` exposes `history_list`/`history_delete`/`history_clear`; `commands/export.rs` exposes `query_export`; `tauri-plugin-dialog` (Rust + `@tauri-apps/plugin-dialog`, capability `dialog:allow-save`) provides the native save dialog; `db/export.rs` implements the shared streaming formatter + temp-file guard, and `db/sqlite/export.rs` / `db/postgres/export.rs` stream rows with 64 KiB buffered I/O (no row cap, full `CellValue` precision, cancellation via the shared active-query registry, temp cleanup + atomic rename). Frontend adds `QuickSwitcher.tsx` (`⌘K`, arrow/Enter/Esc, option-Enter paste, searchable Tables & Views from the loaded schema tree, Connections switch/connect, debounced Query History with open-in-new-tab/paste/delete/clear), `utils/quickSwitcher.ts`, `api/history.ts`, `api/export.ts`, `hooks/useExport.ts`, `QueryTab.exportState` lifecycle, and the results-toolbar `Export…` menu with progress/cancel/status controls. Rust tests cover history insert/search/filter/limit/prune/truncation/delete/clear, automatic query-history recording, streaming SQLite CSV/JSON/JSONL `i64::MAX`/`i64::MIN`/`NULL`/quoting/escaping/raw JSON/base64, export past `DEFAULT_ROW_CAP`, cleanup on runtime error/cancel, and slot release; frontend tests cover quick-switcher helpers and export lifecycle/cancel (`cargo test`: 81 passing; `npx vitest run`: 70 passing). Verification: `cargo check --all-targets`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `npx tsc --noEmit`, `npx vitest run`, and `npm run build` all pass. Phase 5C deviations/notes: `executed_at` is Unix epoch milliseconds (u64/JS number); SQL LIKE wildcards in history search are escaped to match literally; cancellation/failure removes the hidden sibling temp file and never creates the destination (cancelled export returns `QueryExportResult { canceled: true, bytesWritten: 0 }`); exports are not appended to query history; JSON exports are arrays of row objects keyed by column names and JSONL is one object per line; `bytesWritten` counts the final file bytes (0 when cancelled); quick-switcher relation selection defaults to running `SELECT * FROM … LIMIT 100` in a new tab, while Option+Enter pastes the quoted name into the active tab; history selection defaults to opening a new tab with the SQL, while Option+Enter pastes into the active tab; Quick Switcher only searches the active connection's currently loaded schema tree; qualified schema/table matching strips SQL identifier quote characters so both `budget.categories` and `"budget"."categories"` match.
- **Phase 5C follow-up fixes:** (1) Quick Switcher qualified-name search now strips SQL identifier quote characters from both the searchable haystack and query tokens, so `budget.categories`, `budget.cat`, and quoted variants all match `"budget"."categories"`. (2) `KeyringCredentialStore` now caches passwords in memory per connection UUID (seeded on successful reads and writes, invalidated on delete), so repeated connects/tests/reconnects within one app run do not re-open the Keychain and immediately connecting after saving a connection does not read the password back. Unit tests cover cache hits/writes/deletes/clones without touching the real Keychain; `cargo test`: 81 passing.
- **Phase 5D implemented:** native macOS menu bar, window-state persistence, graceful shutdown, and release packaging. Backend adds `menu.rs` (app/File/Edit/Query/View menus with stable action ids, `MenuAction` kebab-case serialization, `menu-action` emission; `cargo test`: 90 passing), `window_state.rs` (lightweight JSON state in `<app-config-dir>/window-state.json`, logical geometry tracking that preserves normal bounds while maximized, atomic writes, monitor work-area clamping/centering with primary fallback, invalid-state rejection), and `ConnectionManager::shutdown` (drains/cancels active queries and closes all sessions; invoked on window close, exit requested, and exit). Frontend adds `utils/appActions.ts` (`listenForMenuActions`, payload validation, `actionForKeyboardEvent`, 100 ms per-action `createActionGate`, DOM routing events), wires every menu action to existing store/editor behavior, adds App-level menu/keyboard duplicate guards, SQL editor Run/Explain request gates, `ResultsGrid` native-copy DOM fallback, and View > Toggle Sidebar (`AppShell`). `tauri.conf.json` enables `app`/`dmg` bundles with `minimumSystemVersion: 11.0`, category `public.app-category.developer-tools`, metadata, and generated icons from `src-tauri/app-icon.png` (`npx tauri icon src-tauri/app-icon.png`); `PACKAGING.md` documents release builds, ad-hoc vs Developer ID signing, notarization, and Gatekeeper troubleshooting. Verification: `cargo check --all-targets`, `cargo clippy --all-targets -- -D warnings`, `cargo test` (90 passing), `npx tsc --noEmit`, `npx vitest run` (74 passing), `npm run build`, and `npx tauri build --debug` all pass; the debug bundle produced `src-tauri/target/debug/bundle/macos/dbloon.app` (48.97 MiB) and `src-tauri/target/debug/bundle/dmg/dbloon_0.1.0_aarch64.dmg` (14.36 MiB), with `Info.plist` confirming `CFBundleIdentifier = com.dbloon.app`, `LSMinimumSystemVersion = 11.0`, `LSApplicationCategoryType = public.app-category.developer-tools`, and `CFBundleIconFile = icon.icns`. Phase 5D deviations/notes: window state uses a small JSON tracker module rather than `tauri-plugin-window-state`; saved geometry is validated in logical coordinates using the primary monitor first and recentered if the saved monitor is disconnected; the identifier retains the `.app` suffix to preserve existing app-config/Keychain data (Tauri warns; documented in `PACKAGING.md`); File > Export Results… opens the existing results-toolbar format picker rather than duplicating export logic; menu accelerators are declared with `CmdOrCtrl+...` strings; custom menu actions and keyboard shortcuts share a 100 ms dedupe gate; native Edit > Copy is bridged to the results grid via a DOM `copy` handler; bundling was verified without an Apple signing identity (ad-hoc linker signature only); the supplied source icon `src-tauri/app-icon.png` was preserved for future regeneration.
- **Phase 5E implemented:** full table export from schema tree nodes. Adds `utils/exportTable.ts` (quoted single-table SELECT builder with column subsets, optional WHERE/ORDER BY/LIMIT validation, blank-limit no-cap semantics, and filename helper) with unit tests; `stores/tableExports.ts` and `hooks/useTableExport.ts` for job lifecycle and cancellation through `query_cancel`; `components/schema/ExportTableModal.tsx` (CSV/JSON/JSONL picker, all-columns default selector, optional WHERE/ORDER BY/LIMIT inputs, quoted SQL preview, native Save Dialog defaulting to `<table_name>.<ext>`, inline structured errors); `components/schema/TableExportToasts.tsx` (global progress/elapsed/cancel toast plus success/canceled/structured-error toasts); schema-tree right-click menu and hover icon on table/view/materialized-view nodes; `api/export.ts::chooseExportDestination` accepts a default filename/title; `App.tsx` mounts the toast stack. Backend was verified unchanged: `query_export` already applies no row cap, streams both drivers, and satisfies CSV header/quoting/NULL/exact-numeric requirements. Verification: `npx tsc --noEmit`, `npx vitest run` (85 passing), and `npm run build` pass.

- **Copy-As SQL actions implemented:** `utils/copySql.ts` provides lossless dialect-aware SQL literal encoding and INSERT/multi-row INSERT/UPDATE/WHERE/IN generators with schema-qualified table metadata and deterministic placeholder fallback; `utils/copySql.test.ts` covers `i64` extremes, `NULL` → `IS NULL`, quote escaping, raw `json`, PostgreSQL/SQLite `bool` and `bytes`, multi-row inserts, update PK/fallback behavior, exact-row where predicates, and deduplicated IN lists; `ResultsGrid` adds the right-click context menu, compact toolbar **Copy ▾** menu, single-column IN enablement, and non-blocking copy confirmation toast; `useTabEditability` exposes resolved table/PK metadata even when a result is read-only. Verification: `npx tsc --noEmit`, `npx vitest run` (121 passing), and `npm run build` pass.

- **Persistent tabs, labeled tabs with per-tab database switching, and connection-independent workbooks implemented:** Backend adds `workspace.rs` (`<app-config-dir>/workspace.db` with `workspace_tabs`, `workbooks`, `workbook_queries`; cascade delete; transactional tab replace/reorder), `models/workspace.rs` (`WorkspaceTab`, `Workbook`, `WorkbookQuery` ts-rs bindings), and `commands/workspace.rs` (`workspace_load_tabs`, `workspace_save_tabs`, `workbook_list`, `workbook_list_queries`, `workbook_create`, `workbook_rename`, `workbook_delete`, `workbook_save_query`, `workbook_update_query`, `workbook_delete_query`, `workbook_reorder_queries`). PostgreSQL/ SQLite database targeting adds `list_databases`, optional `database_name` on `QueryRequest`, `BatchUpdateRequest`, `schema_*`, and `query_export`, and per-`(connection_id, database)` session lookup/isolation with lazy session opening and Keychain reuse. Frontend adds `stores/workbooks.ts`, `api/workbooks.ts`, `api/workspace.ts`, `hooks/useWorkspacePersistence.ts` (startup restore, ~300 ms debounced saves on tab edits/create/close/reorder/switch/database changes, close flush), `hooks/useDatabases.ts`, connection-labeled tabs (`Tab title · connection name` pill, `Unbound`/disconnected indicator), double-click/right-click rename, right-click connection reassignment/Save to Workbook/Close, drag reorder, per-tab database dropdown (disabled `main` for SQLite), `Workbooks` sidebar segmented view (create/rename/delete/expand/open saved queries), `SaveToWorkbookModal`, and linked-tab saved/dirty indicator with `Cmd+S` workbook-query saving when no staged cell edits exist. Tests cover workspace tab save/load/order/active persistence, workbook CRUD + query reorder + cascade delete, `(connection_id, database)` session key isolation/SQLite `main`, tab label formatting (custom title/connection name/unbound/disconnected), database switcher store state, workspace restore/reorder, and workbook store actions. Verification: `cargo check --all-targets`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `npx tsc --noEmit`, `npx vitest run`, `npm run build`.

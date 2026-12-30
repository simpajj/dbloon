# dbloon — Architecture

dbloon is a lightweight, macOS-only native SQL client for **PostgreSQL** and **SQLite**, built with Tauri v2 (Rust backend, React + TypeScript + Vite frontend). This document describes the current architecture: data access, IPC, UI state, local storage, and macOS packaging.

## 1. Non-negotiable constraints

- **No `tauri-plugin-sql`.** All database access uses custom Tauri commands and our own Rust driver layer.
- **PostgreSQL:** `tokio-postgres`, with TLS configured through `tokio-postgres-rustls` behind a pluggable TLS factory.
- **SQLite:** `rusqlite` with the `bundled` feature. Connections are owned by a blocking worker executed via `tokio::task::spawn_blocking`.
- **Safe numeric transport:** PostgreSQL `INT8`/`BIGINT`, `INT2`/`INT4`, `NUMERIC`, and all SQLite integers are **never** serialized as JSON numbers. Values cross IPC only through the tagged `CellValue` enum; 64-bit integers and exact decimals are strings.
- **Streaming:** Result rows are delivered incrementally with `tauri::ipc::Channel<QueryEvent>` in bounded batches.
- **Row limits:** Every query has an effective row cap. The backend applies a default and a hard maximum; the frontend cannot raise it above the hard maximum.
- **Cancellation:** Every in-flight query can be cancelled explicitly — `CancelToken` for PostgreSQL, `InterruptHandle` (plus a progress handler guard) for SQLite.
- **One in-flight query per connection.** This keeps cancellation unambiguous (`CancelToken` is per-connection) and avoids interleaved results/transactions on a single session. Exports, batch updates, and table imports claim the same per-session execution slot.

## 2. Directory layout

### 2.1 `src-tauri/src/`

```text
src-tauri/src/
├── main.rs                      # Binary entry point; calls dbloon_lib::run()
├── lib.rs                       # Tauri builder, state management, command registration, menu/event wiring
├── menu.rs                      # Native macOS menu bar + menu-action event bridge
├── window_state.rs              # Window geometry/maximized persistence + monitor-bounds clamping
├── state.rs                     # ConnectionManager: saved metadata JSON + live sessions + SSH tunnel registry + bounded in-memory result snapshots + export/import orchestration + shutdown
├── history.rs                   # Local app-private query history SQLite store (history.db)
├── workspace.rs                 # Local workspace tabs + connection-independent workbooks SQLite store (workspace.db)
├── credentials.rs               # CredentialStore trait + macOS Keychain (keyring) store for DB passwords and `ssh:<id>` secrets
├── error.rs                     # AppError, ErrorCode, driver-error -> IPC error mapping
│
├── models/                      # Shared IPC models (single source of truth; ts-rs exported)
│   ├── mod.rs
│   ├── connection.rs            # ConnectionConfig, DbDriver, SslMode, ConnectionInfo, ...
│   ├── schema.rs                # SchemaNode, SchemaNodeKind, ColumnMeta, RelationInfo, ForeignKeyMeta
│   ├── value.rs                 # CellValue and constructors / decimal & base64 helpers
│   ├── query.rs                 # QueryRequest, QueryParam, QueryBatch, QueryEvent, QueryStats, LocalQueryResult, limits
│   ├── update.rs                # BatchUpdateRequest + RowUpdate/RowInsert/RowDelete + Result
│   ├── history.rs               # QueryHistoryEntry, HistoryStatus
│   ├── export.rs                # ExportFormat, QueryExportResult
│   ├── import.rs                # ImportRequest, ColumnMapping, ImportProgress, ImportResult, ImportPreview
│   ├── session.rs               # PgSessionInfo (pg_stat_activity + blocking PIDs)
│   └── workspace.rs             # WorkspaceTab, Workbook, WorkbookQuery
│
├── commands/                    # Thin Tauri command adapters only (no driver logic)
│   ├── mod.rs
│   ├── connection.rs            # list/save/delete/test/connect/disconnect
│   ├── session.rs               # pg_list_sessions / pg_cancel_backend / pg_terminate_backend
│   ├── schema.rs                # schema_get_roots / children / columns / ddl / relation_info / foreign_keys
│   ├── update.rs                # execute_batch_update
│   ├── query.rs                 # query_execute / query_cancel
│   ├── local_results.rs         # result_snapshot_create / result_snapshot_query / result_snapshot_drop
│   ├── history.rs               # history_list / history_delete / history_clear
│   ├── export.rs                # query_export
│   ├── import.rs                # table_import / import_preview_file
│   └── workspace.rs             # workspace_* tab persistence + workbook_* CRUD commands
│
├── db/
│   ├── mod.rs                   # SessionHandle, driver-agnostic session interface, constants
│   ├── cancel.rs                # CancelHandle, query registry entries, RAII cleanup guard
│   ├── update.rs                # Request validation + parameterized INSERT/UPDATE/DELETE SQL builders
│   ├── export.rs                # Streaming CSV/JSON/JSONL formatter + temp-file publish guard
│   ├── import.rs                # CSV/JSON/JSONL streaming parser, preview, validation, progress, COPY CSV encoding
│   ├── postgres/
│   │   ├── mod.rs
│   │   ├── connect.rs           # Config building, connect, connection future supervision
│   │   ├── ssh.rs               # Native /usr/bin/ssh tunnel lifecycle, askpass helper, error mapping, validation
│   │   ├── tls.rs               # PgTlsFactory: SslMode -> MakeTlsConnect (rustls / NoTls)
│   │   ├── session.rs           # pg_stat_activity inspection + pg_cancel/terminate backend
│   │   ├── schema.rs            # pg_catalog introspection
│   │   ├── query.rs             # prepare, stream, batching, row cap, cancel handling
│   │   ├── catalog.rs           # pg_type metadata cache / type resolution
│   │   ├── value.rs             # OID-driven binary/text -> CellValue decoders
│   │   ├── update.rs            # BEGIN/UPDATE/COMMIT batch with text-format bind params
│   │   ├── export.rs            # Async streaming export via query_raw/simple_query_raw
│   │   └── import.rs            # COPY ... FROM STDIN sink for CSV; transactional batched INSERTs
│   └── sqlite/
│       ├── mod.rs
│       ├── connect.rs           # Open flags, busy timeout, spawn_blocking worker startup
│       ├── session.rs           # Blocking actor, mailbox, InterruptHandle ownership
│       ├── schema.rs            # sqlite_master / PRAGMA introspection
│       ├── query.rs             # prepare, step loop, batching, row cap, interrupt handling
│       ├── value.rs             # rusqlite ValueRef -> CellValue
│       ├── update.rs            # rusqlite transaction batch with bound params
│       ├── export.rs            # Streaming step loop + buffered file writer
│       └── import.rs            # Transactional prepared INSERT import with savepoint skip mode
│
├── ipc/
│   ├── mod.rs
│   └── query_bridge.rs          # Internal mpsc<QueryEvent> -> tauri::ipc::Channel<QueryEvent>
│
└── util/
    ├── mod.rs
    ├── batching.rs              # Row-count / soft-byte-size batch policy
    ├── encoding.rs              # Base64, canonical decimal strings, finite-float guard
    ├── params.rs                # Placeholder binding resolution + driver placeholder rewriting
    └── sql.rs                   # Single-statement splitting, lexing, placeholder/dollar-quote scanning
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
│   ├── sessions.ts              # pg_list_sessions / pg_cancel_backend / pg_terminate_backend wrappers
│   ├── schema.ts                # schema_* wrappers (including relation metadata)
│   ├── query.ts                 # query_execute with Channel<QueryEvent> lifecycle, query_cancel
│   ├── localResults.ts          # result_snapshot_create / result_snapshot_query / result_snapshot_drop wrappers
│   ├── update.ts                # execute_batch_update wrapper
│   ├── history.ts               # history_list / history_delete / history_clear
│   ├── export.ts                # Native save dialog + query_export wrapper
│   ├── import.ts                # Native open dialog + import_preview_file / table_import wrappers
│   ├── workspace.ts             # workspace_load_tabs / workspace_save_tabs
│   └── workbooks.ts             # workbook_* CRUD + query wrappers
│
├── stores/
│   ├── connections.ts           # Live sessions, connection form state
│   ├── schemaTree.ts            # Lazy per-(connectionId, databaseName) tree/column cache, sidebar DB selection, relation-info + foreign-key caches
│   ├── tableExports.ts          # Full-table export job/toast lifecycle
│   ├── workbooks.ts             # Connection-independent workbooks + saved queries
│   ├── readOnlyGuard.ts         # Pending read-only confirmation prompt state (Run Anyway / Cancel)
│   └── queries.ts               # Query tabs (custom title, connection, database, workbook link), in-flight status, result state/version, Local SQL snapshot state, staged edits/inserts/deletes, virtual columns, explain plans, parameter prompt/values, export state, opt-in profile bars, local filters, Watch state/highlights
│
├── hooks/
│   ├── useQueryExecution.ts     # Starts a query/explain, consumes events, invokes cancel
│   ├── useWatchMode.ts          # Per-tab Watch timers, busy/error/disconnect guardrails, highlight expiry
│   ├── useEditability.ts        # Single-table SELECT + PK editability and result-column mapping
│   ├── useForeignKeys.ts        # Cached foreign-key metadata lookup for the result source table
│   ├── useExport.ts             # Save-dialog + query_export lifecycle/cancel
│   ├── useTableExport.ts        # Full-table export start/cancel over query_export
│   ├── useSchemaTree.ts         # Lazy expansion via schema_get_children / schema_get_columns
│   ├── useWorkspacePersistence.ts # Startup tab restore + debounced workspace_save_tabs + close flush
│   └── useDatabases.ts          # Per-connection list_databases cache/loader for sidebar and tab DB switchers
│
├── components/
│   ├── layout/                  # App shell, split panes, tabs
│   ├── connections/             # Connection dialog/list (no password persistence)
│   ├── schema/                  # Schema tree + sidebar database switcher, ExportTableModal, ImportTableModal, DdlViewerModal, TableExportToasts
│   ├── sessions/                # SessionsModal live PostgreSQL session/lock viewer
│   ├── editor/                  # SQL editor, selection/cursor statement extraction, Explain/Format triggers, parameter prompt modal, database switcher
│   ├── workbooks/               # Workbooks sidebar panel + Save to Workbook modal
│   ├── results/                 # Virtualized grid, quick-filter bar, Local SQL bar, Watch toggle/highlighting, column profile popover/bars, local filter chips, inline editor, commit modal, inspector, FK peek drawer, explain tree, export toolbar
│   └── common/                  # Buttons, dialogs, spinners, error banner, QuickSwitcher modal
│
├── utils/
│   ├── appActions.ts            # Menu action listener/types, keyboard mapping, duplicate-action gate
│   ├── cell.ts                  # Lossless CellValue display/formatting (never Number(I64))
│   ├── jsonPath.ts              # Lossless JSON parsing/path extraction + PostgreSQL/SQLite SQL path formatters
│   ├── copySql.ts               # Dialect-aware SQL literal/INSERT/UPDATE/WHERE/IN formatters
│   ├── formatSql.ts             # SQL formatter wrapper (PostgreSQL/SQLite dialects, graceful fallback)
│   ├── sql.ts                   # Quote identifiers, determine statement at cursor/selection
│   ├── params.ts                # Detect :name/$N placeholders; parameter input validation/conversion
│   ├── editability.ts           # Conservative single-table SELECT + PK mapping analysis
│   ├── foreignKeys.ts           # FK column lookup, target labels, lossless lookup SELECT builder
│   ├── rowDiff.ts               # Watch snapshot diff (PK-keyed or positional; exact CellValue keys)
│   ├── edits.ts                 # Staged edit helpers, cell validation, SQL diff preview
│   ├── explain.ts               # EXPLAIN SQL wrappers + PostgreSQL/SQLite plan parsers
│   ├── exportTable.ts           # Quoted export SELECT builder/validation + filename helper
│   ├── importTable.ts           # Import format inference, auto-mapping, mapped preview, COPY eligibility
│   ├── environment.ts           # Environment labels, derived colors, alert badges
│   ├── sessions.ts              # Session filtering/sorting, state tones, duration formatting
│   ├── readOnlyGuard.ts         # Read-only connection classification + statement confirmation rule
│   ├── quickFilter.ts           # Single-table SELECT WHERE inject/replace/clear helper + table metadata builder
│   ├── columnProfile.ts         # Lazy client-side column stats/profiler cache + local row filtering helpers
│   └── quickSwitcher.ts         # Loaded relation flattening, token matching, SQL snippets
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

/// Environment tag for a saved connection; legacy files default to `None`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionEnvironment {
    #[default]
    None,
    Local,
    Staging,
    Production,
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
        #[serde(default)]
        environment: ConnectionEnvironment, // defaults to None for legacy connections.json
        #[serde(default)]
        read_only: bool,                    // guardrail: blocks inline edits, confirms mutating SQL, sets PG session read-only
        #[serde(default)]
        ssh: Option<SshConfig>,             // optional SSH bastion tunnel; legacy files default to None
    },
    Sqlite {
        id: ConnectionId,
        name: String,
        path: String,                       // absolute path to the database file
        read_only: bool,                    // driver-level SQLITE_OPEN_READ_ONLY + guardrail
        create_if_missing: bool,            // ignored/rejected when read_only is true
        #[serde(default)]
        environment: ConnectionEnvironment, // defaults to None for legacy connections.json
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum SshAuthMethod {
    Key,
    Password,
    #[default]
    Agent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub enabled: bool,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,                      // defaults to 22
    pub username: String,
    pub auth_method: SshAuthMethod,     // key | password | agent
    pub private_key_path: Option<String>,
}
```

```ts
export type ConnectionId = string;

export type DbDriver = "postgres" | "sqlite";
export type ConnectionEnvironment = "none" | "local" | "staging" | "production";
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
      environment: ConnectionEnvironment;
      readOnly: boolean; // read-only guardrail
      ssh: SshConfig | null;
    }
  | {
      driver: "sqlite";
      id: ConnectionId;
      name: string;
      path: string;
      readOnly: boolean; // driver-level read-only + guardrail
      createIfMissing: boolean;
      environment: ConnectionEnvironment;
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

export type SshAuthMethod = "key" | "password" | "agent";

export type SshConfig = {
  enabled: boolean;
  host: string;
  port: number; // default 22
  username: string;
  authMethod: SshAuthMethod;
  privateKeyPath: string | null;
};
```

`environment` defaults to `"none"`, `readOnly` (PostgreSQL guardrail) defaults to `false`, and `ssh` defaults to `null` via `#[serde(default)]`, so legacy `connections.json` files without those keys load cleanly. Environment colors are derived in the UI (production red/rose, staging amber, local emerald) rather than persisted as a separate color field. `ConnectionInfo.readOnly` reflects either SQLite's driver-level flag or the PostgreSQL guardrail flag. When `ssh` is present, `port` defaults to `22` and `authMethod` defaults to `"agent"` for partial legacy objects. `privateKeyPath` is non-secret metadata; SSH passwords and private-key passphrases are never fields on `SshConfig` or `ConnectionConfig`.

**Passwords and SSH secrets are not part of `ConnectionConfig`.** Saved connection metadata (non-secret fields) is persisted as JSON in the Tauri app config directory (`connections.json`). PostgreSQL passwords are stored in the macOS Keychain via the `keyring` crate, keyed by the connection UUID, and are supplied separately to `save_connection` / `test_connection`; they are never returned to the frontend, logged, or written to the metadata JSON. SSH passwords and private-key passphrases use a separate Keychain account key convention, `ssh:<connection_id>`, within the same service (`com.dbloon.app`), and are supplied through `sshSecret` / `sshSecretOverride`. Saving with `sshSecret: null` preserves an existing saved secret; switching the connection to SSH-disabled, agent auth, or SQLite clears the stale `ssh:<id>` item; deleting a connection removes both the database password and SSH secret. A missing database password is allowed (e.g. trust auth); an unsaved test can supply `passwordOverride` / `sshSecretOverride`. `KeyringCredentialStore` keeps a per-process in-memory cache keyed by the exact Keychain account (connection UUID or `ssh:<id>`): a successful Keychain read seeds the cache (so connect/test/reconnect flows in one app run do not re-open the Keychain for that connection), and a successful save updates it directly (so connecting right after saving does not read the Keychain back). Deletes remove the cached entry. The cache is never persisted; each new app process reads the Keychain again on first use. On ad-hoc signed development builds macOS may still show its Keychain authorization dialog on that first read after a rebuild because the binary's code signature/ACL no longer matches the existing item; signed release builds prompt only until the user grants the app access (e.g. Always Allow).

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyMeta {
    pub column: String,
    pub referenced_schema: Option<String>, // Some for PostgreSQL; None for SQLite
    pub referenced_table: String,
    pub referenced_column: String,
    pub constraint_name: Option<String>,   // PostgreSQL constraint name; None for SQLite
}
```

Composite foreign keys are flattened into one `ForeignKeyMeta` per source/target column pair in key order. PostgreSQL pairs `conkey`/`confkey` with `unnest(... ) WITH ORDINALITY`; SQLite reads `PRAGMA foreign_key_list("table")` and resolves omitted target columns to the parent table's primary key.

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

export type ForeignKeyMeta = {
  column: string;
  referencedSchema: string | null;
  referencedTable: string;
  referencedColumn: string;
  constraintName: string | null;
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
pub struct QueryParam {
    pub name: String,                // canonical placeholder token: ":name" or "$1"
    pub value: CellValue,
}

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
    #[serde(default)]
    pub params: Option<Vec<QueryParam>>, // None = leave SQL untouched (backward compatible)
    #[serde(default)]
    pub record_history: Option<bool>, // None = true; Watch refreshes pass Some(false)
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

export type QueryParam = {
  name: string; // canonical placeholder token: ":name" or "$1"
  value: CellValue;
};

export type QueryRequest = {
  queryId: QueryId;
  connectionId: ConnectionId;
  databaseName: string | null;
  sql: string;
  rowCap: number | null;
  params: QueryParam[] | null;
  recordHistory: boolean | null; // null/true records in history.db; false skips (Watch)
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

export type LocalQueryResult = {
  columns: ColumnMeta[];
  rows: CellValue[][];
  durationMs: number;
  truncated: boolean;
};
```

`LocalQueryResult` is the return type of `result_snapshot_query` (Rust model in `models/query.rs`, generated binding in `src/bindings/LocalQueryResult.ts`). Its `rows` use the same lossless tagged `CellValue` transport as streamed query batches.

Event contract:

- A request accepted by `query_execute` emits **exactly one terminal event**: `finished` or `failed`.
- `started` is emitted once, after statement preparation produces result metadata, and before any `batch`. If preparation fails or the query is cancelled/fails before preparation completes, `failed` or a cancelled `finished` may arrive **without** a preceding `started` (in that case there are no columns and no rows).
- `batch` events only follow `started`; `batchIndex` is contiguous from `0`; no empty batches are sent. Rows are never split across batches.
- `finished` covers success, user cancellation (`canceled: true`), and row-cap truncation (`truncated: true`). `failed` covers SQL, connection, and unsupported-type errors after acceptance. A SQL error occurring after some batches have been delivered is reported as `failed`; the UI keeps already-received rows and displays the error.
- `rowsAffected` is a decimal string when the driver reports an affected-row count for a completed statement (including completed `UPDATE ... RETURNING`). It is `null` for ordinary row-returning queries (`SELECT`), for `DDL` where no count applies (SQLite reports `"0"` for many DDL statements; that is allowed), and whenever the statement is canceled or aborted by the row cap.
- For non-row statements, `started` is emitted with `columns: []`.
- `QueryBatch.queryId` matches the enclosing query; the channel carries events for one query only.
- `QueryRequest.recordHistory` defaults to `true` when omitted/`null`; `false` still executes normally and streams events but does not append an entry to `history.db` (used by Watch refreshes).

**Parameter binding contract.**

- `QueryRequest.params` defaults to `None`/`null`; when absent, SQL is passed through untouched. This preserves full backward compatibility for parameter-free queries and `EXPLAIN`.
- Placeholders are detected only outside single-quoted strings, double-quoted/backtick identifiers, `--` line comments, nested `/* */` block comments, and PostgreSQL `$$`/`$tag$` dollar-quoted bodies. Supported syntax is named `:name` (`[A-Za-z_][A-Za-z0-9_]*`) and PostgreSQL-style positional `$N` (1-based). PostgreSQL `::type` casts, `:=` assignments, SQLite time literals such as `'12:30:00'`, and `:name` inside comments/strings/dollar bodies are not parameters.
- The frontend reports unique placeholders in first-appearance order as canonical tokens (`:name`, `$1`). `QueryParam.name` must match that token exactly; bindings are matched by token (not by array order), and each unique placeholder must have exactly one binding. Missing, duplicate, unknown, or invalid bindings reject the request with `invalidRequest` before execution. Bind values are lossless `CellValue`s: `i64` must be a parseable signed 64-bit decimal string, `f64` must be finite, `bytes` must be valid base64.
- The backend rewrites every placeholder occurrence to driver-native syntax: PostgreSQL `$1`, `$2`, ... (repeated named placeholders share one slot) bound with `tokio-postgres` text-format `ToSql` parameters through the extended protocol; SQLite `?1`, `?2`, ... bound with `rusqlite::params_from_iter` and `SqliteCellParam`. User values are never interpolated into SQL text. Query history records the original SQL with placeholders.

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

### 4.6 Inline editing and batch updates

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
    #[serde(default)]
    pub database_name: Option<String>,   // None = connection default database
    pub rows: Vec<RowUpdate>,            // parameterized UPDATEs
    #[serde(default)]
    pub inserts: Vec<RowInsert>,         // parameterized INSERTs; omitted columns use DB defaults
    #[serde(default)]
    pub deletes: Vec<RowDelete>,         // parameterized DELETEs by primary key
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct InsertValue {
    pub column: String,
    pub value: CellValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RowInsert {
    pub values: Vec<InsertValue>,        // empty values -> INSERT ... DEFAULT VALUES
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RowDelete {
    pub pk_values: Vec<CellValue>,       // aligns with BatchUpdateRequest.pk_columns
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateResult {
    pub rows_updated: String,             // decimal string
    pub rows_inserted: String,            // decimal string
    pub rows_deleted: String,             // decimal string
}
```

`CellValue` values in `BatchUpdateRequest` are bound as driver parameters; they are never interpolated into SQL text. The request holds any mix of `rows` (one parameterized `UPDATE … SET … WHERE <pk> = …` per edited result row, with `assignments` parameters followed by `pk_values` parameters), `inserts` (one parameterized `INSERT INTO … (cols) VALUES (…)` per staged draft row; columns marked DEFAULT are omitted so database defaults/auto-increment primary keys apply, and an all-DEFAULT row becomes `INSERT … DEFAULT VALUES`), and `deletes` (one parameterized `DELETE FROM … WHERE <pk> = …` per staged delete). The backend validates the request before starting a transaction: non-empty table/connection id; non-empty, unique PK columns whenever updates or deletes are present; aligned `pk_values`/`pk_columns` counts; unique non-empty column names per update/insert row; at least one change; finite floats, parseable `i64`, valid base64 bytes. Every `UPDATE` and `DELETE` (and each `INSERT`) must affect exactly 1 row; otherwise the entire transaction rolls back.

### 4.7 Query history and streaming export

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

### 4.8 Workspace tabs and connection-independent workbooks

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

### 4.9 PostgreSQL live sessions

`models/session.rs` defines `PgSessionInfo` (ts-rs exported to `src/bindings/PgSessionInfo.ts`). All fields serialize in camelCase; optional fields serialize as explicit `null`.

```rust
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct PgSessionInfo {
    pub pid: i32,
    pub database_name: Option<String>,
    pub username: Option<String>,
    pub application_name: Option<String>,
    pub client_addr: Option<String>,
    pub state: Option<String>,
    pub wait_event_type: Option<String>,
    pub wait_event: Option<String>,
    pub blocking_pids: Vec<i32>,
    pub duration_ms: Option<String>, // elapsed query/transaction milliseconds
    pub query: Option<String>,
}
```

```ts
export type PgSessionInfo = {
  pid: number;
  databaseName: string | null;
  username: string | null;
  applicationName: string | null;
  clientAddr: string | null;
  state: string | null;
  waitEventType: string | null;
  waitEvent: string | null;
  blockingPids: Array<number>;
  durationMs: string | null; // exact decimal milliseconds, never a JSON number
  query: string | null;
};
```

`blockingPids` comes from `pg_blocking_pids(pid)` when the server provides it, otherwise an empty array. `durationMs` is elapsed milliseconds since `COALESCE(query_start, xact_start, backend_start)` as a decimal string.

### 4.10 Table import and preview

`models/import.rs` defines the import IPC contract (ts-rs exported to `src/bindings/`):

```rust
pub enum ImportMode { Transactional, UseCopy } // camelCase: "transactional" | "useCopy"
pub enum ImportErrorMode { Rollback, Skip }    // lowercase: "rollback" | "skip"

pub struct ColumnMapping {
    pub source_index: usize,              // CSV position (0-based)
    pub source_name: String,              // CSV header / JSON key (UI + JSON/JSONL lookup)
    pub target_column: Option<String>,    // null skips the source field
}

pub struct ImportRequest {
    pub query_id: QueryId,
    pub connection_id: ConnectionId,
    pub database_name: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub source_path: String,
    pub format: ExportFormat,             // "csv" | "json" | "jsonl"
    pub has_header: bool,
    pub delimiter: Option<String>,        // default ",", "\t" accepted for tab
    pub column_mapping: Vec<ColumnMapping>,
    pub mode: ImportMode,                 // default transactional
    pub on_error: ImportErrorMode,        // default rollback
}

pub struct ImportProgress {
    pub query_id: QueryId,
    pub rows_processed: u64,
    pub elapsed_ms: u64,
}

pub struct ImportResult {
    pub query_id: QueryId,
    pub rows_imported: u64,
    pub rows_skipped: u64,
    pub elapsed_ms: u64,
    pub canceled: bool,                   // transaction rolled back
    pub used_copy: bool,                  // PostgreSQL COPY FROM STDIN path used
}

pub struct ImportPreview {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,   // first ~20 sample rows; null = NULL/missing
    pub truncated: bool,                  // source has more rows than the preview limit
}
```

`table_import` accepts `request: ImportRequest` and `on_progress: Channel<ImportProgress>`; `import_preview_file` accepts `sourcePath`, `format`, `hasHeader`, `delimiter`, and optional `limit` (default 20, clamped to 100). All structs serialize camelCase; optional fields serialize as explicit `null`.

## 5. Tauri commands

All commands are registered in `lib.rs` with `tauri::generate_handler![...]`; no SQL plugin is registered. Command arguments are camelCase on the JS side.

```rust
use tauri::ipc::Channel;
use tauri::State;

// Connection lifecycle -------------------------------------------------------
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
    ssh_secret: Option<String>,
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
    ssh_secret_override: Option<String>,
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

// PostgreSQL live sessions / locks -------------------------------------------

#[tauri::command]
pub async fn pg_list_sessions(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
    database_name: Option<String>,
) -> Result<Vec<PgSessionInfo>, AppError>;

#[tauri::command]
pub async fn pg_cancel_backend(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
    pid: i32,
) -> Result<bool, AppError>;

#[tauri::command]
pub async fn pg_terminate_backend(
    state: State<'_, Arc<ConnectionManager>>,
    connection_id: ConnectionId,
    pid: i32,
) -> Result<bool, AppError>;

// Schema introspection --------------------------------------------------------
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

#[tauri::command]
pub async fn schema_get_ddl(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    node_id: NodeId,
) -> Result<String, AppError>;

// Inline-edit metadata lookup --------------------------------------------------

#[tauri::command]
pub async fn schema_get_relation_info(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    schema: Option<String>,
    name: String,
) -> Result<RelationInfo, AppError>;

// Foreign-key metadata lookup -------------------------------------------------

#[tauri::command]
pub async fn schema_get_foreign_keys(
    state: State<'_, AppState>,
    connection_id: ConnectionId,
    database_name: Option<String>,
    schema: Option<String>,
    table: String,
) -> Result<Vec<ForeignKeyMeta>, AppError>;

// Query execution --------------------------------------------------------------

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

// Query-Your-Results (in-memory SQLite snapshots) -----------------------------

#[tauri::command]
pub async fn result_snapshot_create(
    state: State<'_, Arc<ConnectionManager>>,
    snapshot_id: String,
    columns: Vec<ColumnMeta>,
    rows: Vec<Vec<CellValue>>,
) -> Result<(), AppError>;

#[tauri::command]
pub async fn result_snapshot_query(
    state: State<'_, Arc<ConnectionManager>>,
    snapshot_id: String,
    sql: String,
    row_cap: Option<u32>,
) -> Result<LocalQueryResult, AppError>;

#[tauri::command]
pub fn result_snapshot_drop(
    state: State<'_, Arc<ConnectionManager>>,
    snapshot_id: String,
) -> Result<(), AppError>;

// Safe inline cell editing -----------------------------------------------------

#[tauri::command]
pub async fn execute_batch_update(
    state: State<'_, AppState>,
    request: BatchUpdateRequest,
) -> Result<BatchUpdateResult, AppError>;

// Local query history ----------------------------------------------------------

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

// Streaming export -------------------------------------------------------------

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

// Table import -----------------------------------------------------------------

#[tauri::command]
pub async fn table_import(
    state: State<'_, Arc<ConnectionManager>>,
    request: ImportRequest,
    on_progress: Channel<ImportProgress>,
) -> Result<ImportResult, AppError>;

#[tauri::command]
pub async fn import_preview_file(
    source_path: String,
    format: ExportFormat,
    has_header: bool,
    delimiter: Option<String>,
    limit: Option<u32>,
) -> Result<ImportPreview, AppError>;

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
| `save_connection` | Creates or updates saved metadata. Empty `id` → generated UUID v4; non-empty must parse as UUID. If `password` is supplied for PostgreSQL it is stored in the Keychain keyed by that UUID; `password: null` preserves an existing saved password; SQLite with a password is `invalidRequest`. If `sshSecret` is supplied while the SSH tunnel is enabled with password or key auth it is stored under `ssh:<connection UUID>`; `sshSecret: null` preserves an existing SSH secret; supplying an SSH secret for disabled/agent/SQLite configs is `invalidRequest`, and saving disabled/agent/SQLite configs clears any stale `ssh:<id>` item. Returns the saved config (with generated id if applicable). |
| `delete_connection` | Idempotent. Closes active sessions and any cached SSH tunnel, removes saved metadata (persisting the JSON change), and deletes both the database Keychain credential and `ssh:<id>` secret. |
| `test_connection` | Tests an unsaved/saved config without registering a session or mutating metadata. `passwordOverride` / `sshSecretOverride` win; otherwise stored Keychain credentials for `config.id` are used. When SSH is enabled, opens a temporary tunnel, probes through it, and kills/drops the tunnel on both success and error paths. SQLite probing never creates a missing file. Returns server version and latency, or structured `connectionFailed` (including SSH bastion/auth/host-key/bind failures). |
| `connect` | Connects a saved connection by id using saved metadata and its Keychain password (if any), then registers the live session. For SSH-tunneled PostgreSQL connections, lazily starts or reuses one cached tunnel per connection id and connects `tokio-postgres` to the tunnel's loopback port (TLS still uses the configured PostgreSQL SSL mode/hostname policy). Already connected → returns existing `ConnectionInfo`. Concurrent connect for the same id → `connectionBusy`. SQLite honors `readOnly` / `createIfMissing` (opening `SQLITE_OPEN_READ_ONLY` when read-only). PostgreSQL sessions opened from a `readOnly`-flagged config execute `SET default_transaction_read_only = on` and report `ConnectionInfo.readOnly = true`. |
| `disconnect` | Idempotent: closes every live `(connection_id, database)` session and monitoring session for id and kills/drops the cached SSH tunnel; saved metadata and credentials remain. No-op for unknown IDs. |
| `list_databases` | Lists selectable databases: PostgreSQL queries `pg_database` where `datistemplate = false AND datallowconn = true ORDER BY datname`; SQLite returns `["main"]`. Database switching uses a lazily opened/reused session keyed by `(connectionId, databaseName)`, never `USE <db>`. |
| `pg_list_sessions` *(implemented)* | PostgreSQL only; SQLite (or unknown connections) returns a clean `unsupported` / `connectionNotFound` error. Uses a dedicated monitoring connection (keyed by `(connectionId, databaseName)`, lazily opened from saved config + Keychain and closed on disconnect/delete/shutdown) so inspection works while a user query is in flight. Queries `pg_stat_activity`, augments with `pg_blocking_pids(pid)` when available (empty array fallback), excludes only the monitoring backend itself (`a.pid <> pg_backend_pid()`), and orders blocked, active, idle-in-transaction, then longest-running sessions first. Idle sessions are included by default (the UI hides them optionally). `durationMs` is exact elapsed milliseconds as a string. |
| `pg_cancel_backend` *(implemented)* | PostgreSQL only; SQLite → `unsupported`. Validates `pid > 0` (`invalidRequest`), then runs `SELECT pg_catalog.pg_cancel_backend($1)` on the monitoring connection and returns the boolean result. Permission/role failures surface as `queryFailed` with PostgreSQL SQLSTATE preserved (e.g. `42501`). |
| `pg_terminate_backend` *(implemented)* | PostgreSQL only; SQLite → `unsupported`. Validates `pid > 0` (`invalidRequest`), then runs `SELECT pg_catalog.pg_terminate_backend($1)` on the monitoring connection and returns the boolean result. Permission/role failures surface as `queryFailed` with PostgreSQL SQLSTATE preserved. The UI requires explicit confirmation with production/read-only warnings before calling it. |
| `workspace_load_tabs` / `workspace_save_tabs` | Loads workspace tabs ordered by `sortOrder`, or atomically replaces all persisted tabs + active tab in `<app-config-dir>/workspace.db`. No result rows are stored. |
| `workbook_list` / `workbook_list_queries` / `workbook_create` / `workbook_rename` / `workbook_delete` / `workbook_save_query` / `workbook_update_query` / `workbook_delete_query` / `workbook_reorder_queries` | Connection-independent workbook CRUD and saved-query ordering in `workspace.db`. Deleting a workbook cascades to its saved queries. |
| `schema_get_roots` *(implemented)* | Returns root `SchemaNode`s with `parentId: null`. Schema operations serialize via a per-session `tokio::sync::Mutex` and return `connectionBusy` only when a user query is in flight. |
| `schema_get_children` *(implemented)* | Lazily loads immediate children of a node. Node must belong to `connection_id`; wrong kind/unknown ID → `invalidRequest` (or `schemaFailed` if the catalog query fails). Returns `connectionBusy` only if the session has an in-flight user query; concurrent schema operations wait on the session's schema mutex. |
| `schema_get_columns` *(implemented)* | Returns ordered `ColumnMeta` for a table/view/materialized-view node. Other node kinds → `invalidRequest`. Returns `connectionBusy` only if the session has an in-flight user query; concurrent schema operations wait on the session's schema mutex. |
| `schema_get_ddl` *(implemented)* | Returns DDL text for a table, view, materialized view, index, or trigger node validated through the per-session `NodeId` registry; unknown/wrong-kind IDs → `invalidRequest`. SQLite reads `sqlite_master.sql` for the matching `type` + `name` (returning `schemaFailed` when an object is missing or has no stored SQL, such as an autoindex). PostgreSQL reconstructs readable DDL from `pg_catalog`: tables via `format_type`, `pg_get_expr` defaults/generation expressions, `NOT NULL`, `pg_get_constraintdef` constraints, plus trailing non-constraint `pg_get_indexdef` index statements; views/materialized views via `CREATE [MATERIALIZED] VIEW ... AS` + `pg_get_viewdef(oid, true)`; indexes via `pg_get_indexdef(oid)`; triggers via `pg_get_triggerdef(oid, true)`. Supports optional `databaseName` routing and uses the same schema mutex/busy semantics as other schema commands. |
| `schema_get_relation_info` *(implemented)* | Resolves a catalog relation by `schema` (optional for PostgreSQL search-path visibility; ignored/`main` for SQLite) and `name` with bound catalog parameters. Returns canonical `RelationInfo` with ordered columns and `primaryKey` flags, or `schemaFailed` if the relation does not exist. Returns `connectionBusy` only if the session has an in-flight user query; concurrent schema operations wait on the session's schema mutex. |
| `schema_get_foreign_keys` *(implemented)* | Returns column-to-column `ForeignKeyMeta` rows for `schema`/`table` (schema optional for PostgreSQL search-path visibility, ignored/`main` for SQLite). PostgreSQL joins `pg_constraint` (`contype = 'f'`) with `pg_attribute`/`pg_class`/`pg_namespace` using bound catalog parameters and pairs composite `conkey`/`confkey` arrays by ordinality. SQLite queries `PRAGMA foreign_key_list("quoted_table")` with safely doubled identifier quotes, expands composite FKs in `(id, seq)` order, and resolves omitted target columns from the parent primary key. Uses the same schema mutex/busy semantics as other schema commands. |
| `query_execute` *(implemented)* | Targets `request.databaseName` if set (lazily opening/reusing that database session), otherwise the connection's configured database; validates and accepts the request, then streams `QueryEvent`s over `on_event`. Returns `Ok(())` after sending the terminal event. **Pre-acceptance failures reject the invoke promise** with `AppError` and emit no events: invalid request (`invalidRequest`), unknown connection (`connectionNotFound`), another user query is already in flight (`connectionBusy`; a query arriving behind a brief schema lookup waits up to 5s before `connectionBusy`), duplicate active `queryId` (`invalidRequest`). SQL/decoder/runtime errors after acceptance are delivered as `QueryEvent::Failed` and the invoke still resolves `Ok(())` once that event is sent. |
| `query_cancel` *(implemented)* | Requests cancellation for the active query with `queryId`. Returns `true` if an active query was found (including if cancellation was already requested), `false` if no such active query exists (already finished/unknown). Idempotent and safe to race with normal completion. |
| `result_snapshot_create` *(implemented)* | Creates or replaces an in-memory `rusqlite::Connection` (`Connection::open_in_memory()`) keyed by `snapshotId`, creates a `results` table with quoted column names, and inserts all supplied rows inside one transaction with a prepared insert statement. Column declarations follow lossless cell storage classes: `i64`/`bool` → `INTEGER` (i64 parsed as `i64`, never `f64`; bool 1/0), `f64` → `REAL`, `bytes` → `BLOB` (base64 decoded), `text`/`json` → `TEXT`; mixed storage classes use no-coercion BLOB affinity and all-NULL columns fall back to `ColumnMeta.typeName` hints. Rejects empty ids/columns, mismatched row widths, invalid i64/base64/non-finite values with `invalidRequest`. The backend keeps at most `MAX_LOCAL_RESULT_SNAPSHOTS` (16) connections and evicts the oldest on overflow. |
| `result_snapshot_query` *(implemented)* | Executes one read-only SQL statement against snapshot `snapshotId` inside `spawn_blocking`, using the existing SQLite `ValueRef` → `CellValue` decoder (`decode_row`) and `DEFAULT_ROW_CAP` / `MAX_ROW_CAP` semantics (`rowCap: null` default, `0` rejected, larger values clamped). Rejects empty/comment-only, multi-statement, non-`SELECT`/`WITH`/`VALUES` (DML/DDL/ATTACH/PRAGMA) input with `invalidRequest` before preparation and additionally verifies `Statement::readonly()`; unknown/dropped snapshots return `invalidRequest` (`not found`). Returns `LocalQueryResult { columns, rows, durationMs, truncated }`; row-cap truncation stops after the effective cap and reports `truncated: true`. |
| `result_snapshot_drop` *(implemented)* | Removes the snapshot entry and drops its in-memory SQLite connection immediately. Idempotent for unknown snapshot ids. Called by the frontend when a tab closes, a new remote query replaces its results (`beginQuery`), or the user closes/exits Local SQL mode; `ConnectionManager::shutdown` also clears all snapshots. |
| `execute_batch_update` *(implemented)* | Validates `BatchUpdateRequest`, waits briefly (up to 5s) for an in-flight schema operation, then claims the session's single execution slot (busy with a query/update → `connectionBusy`), rejects read-only connections (`session.info.readOnly`, covering SQLite's driver flag and PostgreSQL's guardrail) with `invalidRequest` before any write, and executes the mixed `rows` (UPDATE), `inserts` (INSERT), and `deletes` (DELETE) in one transaction (`BEGIN`/`COMMIT` on PostgreSQL; `rusqlite::Transaction` on SQLite) with bound parameters only. INSERT omits DEFAULT columns (and emits `DEFAULT VALUES` when none are supplied); each `UPDATE` and `DELETE` must affect **exactly 1 row**, and each INSERT must affect 1 row. 0 or >1 rows, any SQL error, or a commit failure rolls the entire transaction back and returns `AppError` (`queryFailed`). Returns `BatchUpdateResult { rowsUpdated, rowsInserted, rowsDeleted }` (decimal strings). |
| `table_import` *(implemented)* | Validates `ImportRequest` (non-empty ids/table/path, valid CSV delimiter, non-empty unique mapped target columns, JSON/JSONL `sourceName` keys) and existing source file, resolves/opens the target database session, rejects read-only connections (`invalidRequest`) before any write, then waits briefly (up to 5s) behind an in-flight schema operation and claims the session's single execution slot (`connectionBusy` on overlap) while registering `queryId` in `active_queries` so `query_cancel(queryId)` cancels it. Emits throttled `ImportProgress { queryId, rowsProcessed, elapsedMs }` (every ~500 rows or ~120 ms, plus a final update). PostgreSQL CSV with `mode = useCopy` and `onError = rollback` streams mapped rows into `COPY "schema"."table" ("col", ...) FROM STDIN WITH (FORMAT csv)` through `tokio-postgres`'s `copy_in` sink (64 KiB chunks, NULL as unquoted empty, every non-NULL quoted) inside `BEGIN`/`COMMIT`; JSON/JSONL, skip mode, and `mode = transactional` use batches of parameterized text-format `INSERT`s inside one transaction (per-row `SAVEPOINT` in skip mode). SQLite always uses one `BEGIN`/`COMMIT` transaction with one prepared parameterized `INSERT` (per-row `SAVEPOINT` in skip mode). Any error in rollback mode or cancellation rolls back the entire transaction and returns a structured `AppError` (row context preserved) or `ImportResult { canceled: true, rowsImported: 0 }`; skip mode commits successful rows and reports `rowsSkipped`. `usedCopy` reports whether server-side COPY performed the import. |
| `import_preview_file` *(implemented)* | Streams at most `limit + 1` rows (default 20, max 100) from a CSV/JSON/JSONL file on a blocking worker without loading the whole file, returning detected column names/keys (generated `column_N` names for headerless CSV), sample values (`null` for NULL/missing, strings for values/nested JSON), and `truncated`. CSV parsing supports RFC 4180 quoting/escaped quotes/embedded commas and newlines with configurable single-character delimiter (and UTF-8 BOM stripping); JSON expects a top-level array of objects; JSONL expects one object per non-empty line. Malformed files return `queryFailed` with row/line context; unreadable paths return `storageFailed`. |
| `history_list` *(implemented)* | Returns `QueryHistoryEntry` rows newest-first (`executed_at DESC, id DESC`) from `<app-config-dir>/history.db`. Optional `search` is a case-insensitive substring match over `sql` and `connection_name` (SQL LIKE wildcards escaped literally); optional `connectionId` filters by connection; optional `limit` defaults to 200 and clamps to `1..=5000`. |
| `history_delete` *(implemented)* | Deletes one history entry by numeric `id`; returns `true` if a row existed and was removed, `false` otherwise. |
| `history_clear` *(implemented)* | Deletes all history, or only rows for optional `connectionId`; returns the number of removed entries. |
| `query_export` *(implemented)* | Validates non-empty `queryId`, SQL, and destination path; waits briefly (up to 5s) behind an in-flight schema operation, then claims the same per-session single execution slot and registers `queryId` in `active_queries` (duplicate/active/busy → `invalidRequest`/`connectionBusy`) so `query_cancel(queryId)` cancels it. Streams rows from the live driver directly to a sibling temporary file via a 64 KiB buffered writer, with no `DEFAULT_ROW_CAP`/`MAX_ROW_CAP` limit, then atomically renames to `destinationPath` on success. CSV/JSON/JSONL formatting preserves `CellValue` precision (see §6.9). Cancellation returns `QueryExportResult { canceled: true, bytesWritten: 0 }`; both cancellation and errors remove the temporary/partial file. SQL/prepare/stream errors return `AppError` (`queryFailed`); file I/O errors return `storageFailed`. |

Tauri argument names on the JS side: `connectionId`, `databaseName`, `pid`, `nodeId`, `queryId`, `request`, `onEvent`, `onProgress`, `config`, `password`, `passwordOverride`, `sshSecret`, `sshSecretOverride`, `format`, `destinationPath`, `sourcePath`, `hasHeader`, `delimiter`, `search`, `limit`, `id`, `tabs`, `activeTabId`, `workbookId`, `queryId`, `queryIds`, `title`, `sql`, `snapshotId`, `columns`, `rows`, `rowCap`. For optional fields, JS passes `null` when absent. `query_execute` uses `onEvent` (not camel-casing a channel payload); the event payload itself is the serialized `QueryEvent`.

EXPLAIN adds no backend commands: the frontend wraps the extracted statement in driver-specific EXPLAIN syntax and sends it through the existing `query_execute` / `query_cancel` pipeline.

### 5.2 JavaScript wrapper shapes (`src/api/`)

```ts
import { Channel, invoke } from "@tauri-apps/api/core";

// Connection wrappers
export const listConnections = () =>
  invoke<ConnectionConfig[]>("list_connections");

export const saveConnection = (
  config: ConnectionConfig,
  password: string | null,
  sshSecret: string | null,
) => invoke<ConnectionConfig>("save_connection", { config, password, sshSecret });

export const deleteConnection = (connectionId: ConnectionId) =>
  invoke<void>("delete_connection", { connectionId });

export const testConnection = (
  config: ConnectionConfig,
  passwordOverride: string | null,
  sshSecretOverride: string | null,
) => invoke<ConnectionTestResult>("test_connection", {
  config,
  passwordOverride,
  sshSecretOverride,
});

export const connect = (connectionId: ConnectionId) =>
  invoke<ConnectionInfo>("connect", { connectionId });

export const disconnect = (connectionId: ConnectionId) =>
  invoke<void>("disconnect", { connectionId });

// PostgreSQL live session wrappers

export const listPgSessions = (
  connectionId: ConnectionId,
  databaseName: string | null,
) => invoke<PgSessionInfo[]>("pg_list_sessions", { connectionId, databaseName });

export const cancelPgBackend = (connectionId: ConnectionId, pid: number) =>
  invoke<boolean>("pg_cancel_backend", { connectionId, pid });

export const terminatePgBackend = (connectionId: ConnectionId, pid: number) =>
  invoke<boolean>("pg_terminate_backend", { connectionId, pid });

// Schema and query wrappers

export const schemaGetChildren = (connectionId: ConnectionId, nodeId: NodeId) =>
  invoke<SchemaNode[]>("schema_get_children", { connectionId, nodeId });

export const schemaGetDdl = (
  connectionId: ConnectionId,
  nodeId: NodeId,
  databaseName: string | null = null,
) => invoke<string>("schema_get_ddl", { connectionId, databaseName, nodeId });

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

// Local result snapshot wrappers
export const resultSnapshotCreate = (
  snapshotId: string,
  columns: ColumnMeta[],
  rows: CellValue[][],
) => invoke<void>("result_snapshot_create", { snapshotId, columns, rows });

export const resultSnapshotQuery = (
  snapshotId: string,
  sql: string,
  rowCap: number | null = null,
) => invoke<LocalQueryResult>("result_snapshot_query", { snapshotId, sql, rowCap });

export const resultSnapshotDrop = (snapshotId: string) =>
  invoke<void>("result_snapshot_drop", { snapshotId });

// Inline editing wrappers

export const schemaGetRelationInfo = (
  connectionId: ConnectionId,
  databaseName: string | null,
  schema: string | null,
  name: string,
) => invoke<RelationInfo>("schema_get_relation_info", {
  connectionId,
  databaseName,
  schema,
  name,
});

export const schemaGetForeignKeys = (
  connectionId: ConnectionId,
  databaseName: string | null,
  schema: string | null,
  table: string,
) => invoke<ForeignKeyMeta[]>("schema_get_foreign_keys", {
  connectionId,
  databaseName,
  schema,
  table,
});

export const executeBatchUpdate = (request: BatchUpdateRequest) =>
  invoke<BatchUpdateResult>("execute_batch_update", { request });

// Query history and streaming export wrappers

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

Import wrappers live in `src/api/import.ts`:

```ts
// Uses @tauri-apps/plugin-dialog open(); capability grants "dialog:allow-open".
export async function chooseImportSourceFile(): Promise<string | null> {
  return open({ title: "Choose File to Import", multiple: false, directory: false,
    filters: [{ name: "CSV file", extensions: ["csv"] }, ...] });
}

export const importPreviewFile = (args: {
  sourcePath: string;
  format: ExportFormat;
  hasHeader: boolean;
  delimiter: string | null;
  limit?: number;
}) => invoke<ImportPreview>("import_preview_file", args);

export async function tableImport(
  request: ImportRequest,
  onProgress: (progress: ImportProgress) => void,
): Promise<ImportResult> {
  const channel = new Channel<ImportProgress>();
  channel.onmessage = onProgress;
  return invoke<ImportResult>("table_import", { request, onProgress: channel });
}
```

Pure helpers in `src/utils/importTable.ts` infer format from filename, auto-map source columns to target columns case-insensitively (one target per source, unmatched => skip), project mapped preview rows, and decide whether fast COPY is eligible (`postgres` + `csv` + `rollback`).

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
- Disconnect removes every `(connection_id, database)` session for that connection, closes its monitoring sessions, kills/drops its cached SSH tunnel, and triggers cancellation/shutdown. Application exit does the same for all sessions and drains/kills every cached SSH tunnel.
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
- PostgreSQL connections opened with the `readOnly` guardrail set `default_transaction_read_only = on` on the session at connect time as defense-in-depth. The frontend confirmation guardrail below is still the primary UX because the flag can be changed/overridden by SQL; toggling `readOnly` on an already-open session takes effect after reconnecting (client-side checks update immediately from saved config/session metadata).

### 6.3 Execution and streaming flow

1. `commands/query.rs` validates the request and resolves the session.
2. The session waits (bounded to 5s) for any brief in-flight schema operation, then claims its in-flight query slot (else `connectionBusy` if another user query is running), registers the `QueryId` in `active_queries` with driver cancel info, and starts the driver operation. The registry entry is guarded by RAII cleanup. On the frontend, `runQueryExecute`/`runQueryExplain` also await the per-`(connectionId, database)` schema queue (`waitForSchemaOperations`) before firing `query_execute`, so sidebar expansion/column and relation-info lookups do not overlap a user query.
3. The driver prepares exactly one SQL statement. Multiple statements, empty SQL, or parse errors fail the query (`invalidRequest` or `queryFailed` as appropriate) before execution. If `QueryRequest.params` is provided, the driver resolves and rewrites `:name` / `$N` placeholders into driver-native bound parameters before preparation (see §6.18).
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

### 6.6 Safe inline cell editing

**Editability gate (frontend + catalog metadata).** Inline editing, Insert Row, and Delete Row are enabled only when all of the following hold; otherwise the grid renders a subtle `Read-only` indicator whose tooltip states the exact reason:

1. The executed statement is a **simple single-table `SELECT`**. `utils/editability.ts` conservatively tokenizes SQL (skipping strings, quoted identifiers, comments, and dollar-quoted bodies) and rejects CTEs (`WITH`), `DISTINCT`, `JOIN`s, comma/multi-table `FROM`s, derived tables/table functions, `GROUP BY`/`HAVING`/window clauses, `UNION`/`INTERSECT`/`EXCEPT`, aggregates, target-list subqueries/expressions, and literals in the target list. Target items must be `*`, `qualifier.*`, or simple (optionally aliased/qualified) column references; `WHERE`/`ORDER BY`/`LIMIT`/`OFFSET` are allowed.
2. The parsed relation resolves through `schema_get_relation_info` (cached per `(connectionId, databaseName, schema, relation)` in the schema queue; per-database schema refresh and disconnect invalidate it) to a **base table** (`kind = table`), not a view or materialized view.
3. The relation has a non-empty catalog **primary key**, and the result column mapping (by ordinal, including star expansion and aliases) contains every PK column exactly once. Result columns are mapped back to source table columns; duplicate source columns or a mapping length mismatch keep the grid read-only.

**Staged local edits, inserts, and deletes.** All staged changes live on `QueryTab` and are never sent to the database until commit:

- `edits` is keyed by `originalRow:columnIndex`. Each `StagedEdit` retains `{ original, value }` so staging the original value again or `Escape` / the cell or row revert button restores the committed value. Modified cells get an amber tint/border and rows show an amber row number with a revert action.
- `stagedInserts: StagedInsertRow[]` holds draft rows appended at the bottom of the grid with an emerald/green row tint and a `+` row header. Each draft stores `{ id, values }` where `values[col] === null` means SQL `DEFAULT` (rendered dimmed/italic; omitted from INSERT), while `{ type: "null" }` is an explicit SQL `NULL` so `NULL` remains toggleable independently. The editor for a draft cell exposes both `DEFAULT` and `NULL` controls plus type-specific input (`InlineCellEditor`), and explicit draft cells can be reset to `DEFAULT` inline. The toolbar `+ Row` action (and context-menu `Add Row`) adds a draft. The row context menu's `Duplicate Row` prefills non-PK columns from the selected/effective row and leaves PK columns as `DEFAULT`. Deleting a draft row removes it immediately from `stagedInserts`.
- `stagedDeletes: number[]` holds original flat result-row indexes marked for deletion. Those rows stay visible in place with a subtle red tint, red row number, and strikethrough; the row header and context menu offer `Undo Delete Row` (`undoDeleteRow`). Staging a delete clears that row's staged cell edits and ignores later edits on it. Staging delete from the context menu or pressing `Backspace`/`Delete` while a row header is selected; `Discard` clears edits, inserts, and deletes together. `Cmd+S` (or `Review & Commit`) opens the preview modal whenever any of the three collections is non-empty.

**Preview and atomic commit.** `utils/edits.ts::buildBatchPlan` produces both the exact `BatchUpdateRequest` and the statement/parameter preview: UPDATEs grouped per result row (assignments ordered by result-column index; original committed PK values kept for `WHERE` even if the PK cell itself is staged), INSERTs for each draft row with `DEFAULT` columns omitted (all-default becomes `DEFAULT VALUES`), and DELETE statements using PK predicates. It uses the same quoting and placeholder style as Rust (`$1…` PostgreSQL, `?1…` SQLite). The review modal displays the row-count summary (e.g. `+1 insert · ~2 updates · -1 delete`), every generated INSERT/UPDATE/DELETE statement with its bound parameter list (with type/role), and blocks Commit behind an explicit "I have reviewed…" checkbox. `execute_batch_update` re-validates the structured request in Rust and never interpolates cell values:

- **PostgreSQL:** `BEGIN` → one `client.execute` per UPDATE/INSERT/DELETE using a text-format `ToSql` parameter bound to the server-inferred column type (exact `int8`, `numeric`, `json`/`jsonb`, dates/enums/extensions via PostgreSQL text input; `NULL` as `IsNull::Yes`; `bytea` as `\x` hex) → verify affected rows == 1 → `COMMIT`; any error or 0/>1 rows triggers `ROLLBACK`.
- **SQLite:** `rusqlite::Transaction` → one prepared parameterized `execute` per UPDATE/INSERT/DELETE (`Null` → NULL, `Bool` → 0/1, `I64` → `i64`, `F64` → `f64`, `Text`/`Json` → text, `Bytes` → blob) → verify affected rows == 1 → `commit()`; any error or 0/>1 rows rolls back the whole transaction.
- On success the frontend clears all staged changes/review state and re-runs the tab's query (`lastExecutedSql`) so server-generated primary keys and column defaults appear immediately; errors keep staged changes intact for correction or discard. The connection slot is released on every exit path via an RAII guard.

### 6.7 EXPLAIN plan viewer

**Trigger and query wrapping.** The editor toolbar `Explain` button and `⌘⇧E` extract the active selection or statement at the cursor with `utils/sql.ts::extractStatement`, then call `useQueryExecution.explain`, which reuses `query_execute` / `query_cancel` (including cancellation and connection-busy handling) without adding Tauri commands. PostgreSQL runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) <sql>`; an `ANALYZE` toggle in the editor toolbar switches to plan-only `EXPLAIN (FORMAT JSON) <sql>` so mutating statements can be inspected without executing them. SQLite always runs `EXPLAIN QUERY PLAN <sql>`.

**Plan parsing (`utils/explain.ts`).** PostgreSQL JSON plans (`[{ "Plan": ... }]`, including nested `Plans`) are normalized into `ExplainNode`s with `nodeType`, relation/alias/index, startup/total cost, plan/actual rows, actual time, loops, shared buffer hits/reads, filter, raw JSON, and `children`. Inclusive node time is `actualTotalTime * loops`; exclusive self-time subtracts direct children's inclusive time. Self-time and self-cost percentages are relative to the root; nodes over 30% of root self-time or self-cost are marked high-cost/slow; estimated vs actual rows more than 10× apart are marked as row-estimate mismatches (with inclusive/self percentages and mismatch ratio exposed to the UI). SQLite `EXPLAIN QUERY PLAN` rows (`id`, `parent`, `detail`) are linked into a tree by parent ID and classified as `SCAN` (warning), `SEARCH` (index-backed), or other; relation/alias/index names are extracted from `detail` best-effort. Malformed or unexpected output falls back to displaying the raw plan text instead of failing the view.

**UI (`components/results/ExplainView.tsx`).** The bottom results pane shows a `Results | Explain` tab toggle whenever an explain run or plan is present; explain state and plans live on `QueryTab` separately from grid rows so running Explain preserves existing results. The compact collapsible tree renders badges for Seq Scan / SCAN TABLE (warning), Index Scan / SEARCH (positive), Slow/High cost, and row-estimate mismatch, plus per-node metrics. Selecting a node opens the detail inspector with costs/timing, buffers, filter/index conditions, index/relation metadata, and the node's raw JSON; the header shows driver/analyze mode, planning/execution durations, and expand/collapse-all controls. Explain errors use the existing error banner, and explain cancellation uses the existing cancel button/shortcut.

### 6.8 Local query history

`ConnectionManager::load` opens the app-private history database at `<app-config-dir>/history.db` (derived as a sibling of `connections.json`; it is never created inside a user's target database) and stores it behind a mutex; schema/index creation is idempotent. The `start_query` driver task records every accepted query after its terminal event with `status` = `success` / `canceled` / `truncated` / `failed`, `rows_returned`, `duration_ms`, connection id/name, driver, SQL, and `error_message` for failed runs (panel/channel-closed runs are not recorded). Queries with `QueryRequest.record_history = Some(false)` (Watch refreshes) are intentionally omitted from history. SQL longer than 100,000 UTF-8 bytes is truncated on a char boundary with a marker; error messages are capped at 8,000 bytes. Inserting a record prunes anything beyond the newest 5,000 entries (`executed_at DESC, id DESC`). History operations map SQLite failures to `storageFailed`. Query exports are not appended to query history.

Frontend `api/history.ts` wraps the three commands. `components/common/QuickSwitcher.tsx` opens history through a 100 ms debounced `history_list` search (limit 50), offers per-row delete and section `Clear`, and displays history with connection name, driver, timestamp, status/error, and collapsed SQL. `QueryHistoryEntry.executed_at` is Unix epoch milliseconds exposed as a JS number via the ts-rs large-int configuration.

### 6.9 Quick Switcher and streaming export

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

### 6.10 Native macOS polish and release packaging

**Native menu bar (`src-tauri/src/menu.rs`).** `lib.rs` installs a macOS menu bar with the `dbloon` app menu (About, Services, Hide dbloon, Hide Others, Show All, Quit dbloon), `File` (New Tab `Cmd+T`, Close Tab `Cmd+W`, New Connection… `Cmd+N`, Export Results…), `Edit` (native Undo/Redo/Cut/Copy/Paste/Select All predefined items so shortcut handling works inside WKWebView), `Query` (Run `Cmd+Enter`, Cancel `Cmd+.`, Explain `Cmd+Shift+E`, Format SQL `Cmd+Shift+F`, Commit Staged Edits `Cmd+S`), and `View` (Quick Switcher `Cmd+K`, Toggle Sidebar `Cmd+B`). Custom items have stable kebab-case ids matching the serde-serialized `MenuAction` enum; `Builder::on_menu_event` forwards them through `app.emit("menu-action", action)` to the frontend. Predefined app/edit items stay native and are not emitted as actions.

**Frontend action routing (`src/utils/appActions.ts`, `App.tsx`).** `listenForMenuActions` subscribes to `menu-action` events (no-op outside Tauri), parses/validates payloads, and dispatches the same shared action handlers used by the existing window keyboard listener. `actionForKeyboardEvent` maps the remaining macOS shortcuts to the same action union. A per-action 100 ms `createActionGate` dedupes the case where AppKit delivers both a menu action and a DOM keydown, and `SqlEditor` uses a local gate between its CodeMirror `Mod-Enter` / `Shift-Mod-f` keybindings and the `RUN_REQUEST_EVENT` / `FORMAT_REQUEST_EVENT` menu actions so Run and Format never fire twice. Actions call existing store behavior: New Tab / Close Tab / New Connection / Quick Switcher / Commit Staged Edits / Cancel Query; Export Results dispatches `EXPORT_REQUEST_EVENT` which opens the active results-toolbar Export… format menu; Toggle Sidebar dispatches `TOGGLE_SIDEBAR_EVENT` which hides/shows the sidebar in `AppShell`; Run/Explain/Format dispatch DOM events consumed by the mounted `SqlEditor`. Because native Edit > Copy intercepts `Cmd+C` at the AppKit menu level, `ResultsGrid` also listens for the DOM `copy` event when the grid itself has focus and writes the selected cells as TSV through `clipboardData` (the existing `Cmd+C` keydown handler remains for browser/test environments).

**Window state persistence (`src-tauri/src/window_state.rs`).** Instead of an extra plugin, the main window's last normal geometry and maximized state are stored in `<app-config-dir>/window-state.json` (`version: 1`, logical `x`/`y`/`width`/`height`, `maximized`). `WindowStateTracker` is managed by Tauri and updated from `WindowEvent::Moved`/`Resized`/`ScaleFactorChanged`; maximized/fullscreen/minimized events do not overwrite the last normal bounds. State is written atomically (temp file + rename) on `CloseRequested` and on `RunEvent::ExitRequested`. On startup `restore` clamps the saved geometry to currently available monitor work areas (primary monitor first), clamps size to the work area with 900×600 minimums, and centers the window on the primary monitor when the saved monitor is disconnected/off-screen. Corrupt, invalid, or wrong-version JSON is ignored and defaults to the configured centered 1280×800 window.

**Graceful shutdown.** `ConnectionManager::shutdown` drains the active-query registry and requests synchronous cancellation for every in-flight query/export (`InterruptHandle` for SQLite, spawned TLS-aware cancel for PostgreSQL), then drains live sessions, marks them unhealthy, and closes them (aborting the PostgreSQL connection task / dropping SQLite handles). It is called on main-window `CloseRequested` and again on `RunEvent::ExitRequested`/`Exit`, and is idempotent so the close → exit event sequence is safe. Closing the window or quitting therefore cancels in-flight work before active DB sessions are dropped.

**Release packaging.** `tauri.conf.json` enables bundles (`active: true`, targets `app` and `dmg`), sets `macOS.minimumSystemVersion` to `11.0`, category `public.app-category.developer-tools`, product/copyright/description metadata, and the generated icon set (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.icns` from the 512 px `icon.png`). `PACKAGING.md` documents release/debug build commands, ad-hoc vs Developer ID signing, notarization environment/API-key flows, manual `notarytool`/`stapler` fallback, Gatekeeper troubleshooting, and the exact verified `.app`/`.dmg` bundle output. The existing `com.dbloon.app` identifier is retained for app-config/Keychain-service data compatibility (Tauri's `.app` suffix warning is documented).

### 6.11 Full table export

**Schema tree entry points (`components/schema/SchemaTree.tsx`).** `table`, `view`, and `materializedView` nodes expose an `Export Table Data…` quick-action icon on hover and the same action in a right-click context menu (alongside the existing `Query SELECT * LIMIT 100` action). Context-menu coordinates are viewport-clamped and dismissed on outside click, `Esc`, resize, or scroll. The tree resolves the relation's schema/database qualifier via `stores/schemaTree.ts::resolveNodeQualifiedParts` and opens `components/schema/ExportTableModal.tsx`.

**Export modal (`ExportTableModal.tsx`).** Opening the modal loads ordered column metadata through the cached, per-connection-serially-queued `schema_get_relation_info` call (canonicalizing PostgreSQL schema/name and accepting `main` for SQLite) and shows structured errors with Retry on failure. Controls: format picker `CSV` (default) / `JSON` / `JSONL`; column selector with all columns checked by default plus All/None; optional `WHERE`, `ORDER BY`, and `LIMIT` inputs (blank by default). `utils/exportTable.ts::buildTableExportQuery` builds the previewed single-table SELECT using `utils/sql.ts::quoteIdentifier`/`quoteQualifiedName`, strips optional leading `WHERE`/`ORDER BY`/`LIMIT` keywords, appends clauses on separate lines, omits blank clauses (so a blank limit exports all rows with no cap), and rejects empty column selection, top-level semicolons, incomplete clauses, unclosed block comments, and non-numeric limits inline. Clicking `Export…` opens the native save dialog via `api/export.ts::chooseExportDestination` with default filename `<table_name>.<ext>`, generates a fresh client-side UUID `queryId`, starts the existing streaming `query_export` command through `hooks/useTableExport.ts::runTableExport`, and closes the modal.

**Progress, cancellation, and toasts (`stores/tableExports.ts`, `TableExportToasts.tsx`).** `runTableExport` records a job in the table-exports store and posts progress to `query_export`; the global toast stack (rendered by `App.tsx`) shows the table name, format, live elapsed time, and a `Cancel` button wired to `query_cancel(queryId)`. Success shows a subtle auto-dismissing toast with the exported row count and saved filename; cancellation shows a warning toast; failures show the structured `AppError` code/message/SQLSTATE/detail/hint inline in a dismissible toast. No `alert()` is used. The backend `query_export` path is reused unchanged: it imposes no `DEFAULT_ROW_CAP`/`MAX_ROW_CAP`, streams PostgreSQL and SQLite rows directly to the sibling temp file with 64 KiB buffering, emits CSV headers with RFC 4180 quoting/escaping and empty unquoted `NULL` fields, and preserves exact `i64`/`numeric` digits via `CellValue` formatting.



### 6.12 Copy-As SQL actions

**Pure formatters (`utils/copySql.ts`).** Dialect-aware helpers encode `CellValue` into lossless SQL literals (`NULL`; `TRUE`/`FALSE` for PostgreSQL vs `1`/`0` for SQLite; exact unquoted `i64` decimal strings without `Number()`; finite `f64`; single-quoted text and raw `json` with `''` escaping; `'\x...'::bytea` for PostgreSQL vs `X'...'` for SQLite from base64 bytes) and generate SQL `INSERT` (single-row statements per line), multi-row batch `INSERT`, `UPDATE` (primary-key `WHERE` when known, otherwise a commented fallback over non-selected or all columns), exact-row `WHERE` predicates (`IS NULL` for `NULL`, `OR` across rows), and deduplicated single-column `IN (...)` lists (parenthesized `("col" IN (...) OR "col" IS NULL)` when `NULL` is present, otherwise bare `"col" IN (...)`). Table names are double-quoted and schema-qualified from canonical relation metadata when available, otherwise falling back to `"table_name"`; identifiers escape embedded double quotes.

**Grid UI (`components/results/ResultsGrid.tsx`, `hooks/useEditability.ts`).** The grid exposes a right-click context menu on cells and a compact toolbar **Copy ▾** menu with `Copy (TSV)` (`⌘C`), `Copy as CSV`, `Copy as JSON`, and SQL actions: `Copy as SQL INSERT`, `Copy as SQL INSERT (multi-row)`, `Copy as SQL UPDATE`, `Copy as SQL WHERE`, and `Copy as SQL IN (...)` (enabled only for a single-column selection). Copy actions use the current selection (respecting sort order and staged edits), map result columns back to source table columns and PK metadata from editability lookup, show a brief non-blocking confirmation toast (for example `Copied 12 rows as SQL INSERT`), and never round-trip `i64`/`json` values through JS numbers.

### 6.13 Schema sidebar multi-database inspection

**Sidebar database switcher (`components/layout/Sidebar.tsx`, `components/schema/SchemaTree.tsx`).** For connected PostgreSQL connections the Schema pane renders a compact database selector above `Filter schema…`, populated from `list_databases(connectionId)` through `hooks/useDatabases.ts` (the hook also exposes the raw backend list so a persisted selection that disappears on the server can fall back to the configured database or the first available DB). SQLite always shows a disabled static `main` option. The sidebar status line shows the currently inspected database (`PostgreSQL <version> · <selected_db>` / `SQLite <version> · main`), and the existing Refresh button refreshes both the database list and the selected database's schema tree (or the list retry action does the same). The selection is tracked in `stores/schemaTree.ts::selectedDatabaseByConnection` (defaulting to the connection's configured database, or `main` for SQLite) and persisted best-effort to webview `localStorage` under `dbloon.selectedDatabaseByConnection.v1`.

**Per-`(connectionId, databaseName)` frontend cache (`stores/schemaTree.ts`).** Cached schema trees, expanded node state, per-relation column metadata, per-node column errors, and search filters live in `trees[schemaTreeKey(connectionId, databaseName)]` where the key is `connectionId + "\0" + databaseName`. Schema requests and epochs are queued per cache key, matching the backend's per-session single-schema-operation rule, and `relationInfoCache` keys include the database name (`(connectionId, databaseName, schema, relation)`). Switching the sidebar database selects that tree immediately: unloaded databases request `schema_get_roots(connectionId, database)` for that pair; cached databases render instantly without refetching. Each database keeps its own search filter, so switching clears an inapplicable filter (new trees start empty) or re-applies the cached tree's own filter cleanly. `refresh(connectionId, database)` resets and reloads only that database's tree and invalidates only its relation-info and foreign-key caches for that database; `clearConnection(connectionId)` removes all cached trees, relation metadata, and foreign-key metadata for the connection while retaining the persisted database selection for reconnect. `foreignKeyCache` uses the same `(connectionId, databaseName, schema, table)` key and schema operation queue as `relationInfoCache`.

**Cross-feature targeting.** The sidebar-selected database (`utils/databaseSelection.ts::selectedSidebarDatabase`) is the target for sidebar relation actions: double-click/quick-preview runs `SELECT * FROM … LIMIT 100` in a new tab with that `databaseName`, and `Export Table Data…` passes it through the modal to `schema_get_relation_info` / `query_export`. `Cmd+T` (and the New Query buttons) default new tabs to the sidebar-selected database. The Quick Switcher flattens all loaded database trees for the active connection, prefixes relation labels with the database when multiple databases are loaded, and opens a relation in its own database. SQL editor autocomplete looks up the cached tree for the active tab's `(connectionId, databaseName)` (resolved to the configured default / `main` when unset) and lazily loads that pair's roots when needed, so metadata from one tab database never leaks into another. On the Rust side, `disconnect`/`delete_connection`/`shutdown` close every lazy `(connection_id, database)` session for the connection and clear each session's schema node registry (`NodeRegistry::clear`) before dropping the session.

### 6.14 Foreign-key jump and inline peek

**Metadata (`schema_get_foreign_keys`, `stores/schemaTree.ts`).** Foreign keys for the query's resolved source table are fetched lazily through `schema_get_foreign_keys(connectionId, databaseName, schema, table)` and cached per `(connectionId, databaseName, schema, table)` alongside relation/PK metadata in `foreignKeyCache`. The cache shares the per-database schema operation queue and is invalidated by per-database refresh or connection clear. `hooks/useForeignKeys.ts` loads metadata only after `useTabEditability` resolves the relation and result-column mapping (`utils/editability.ts::mapResultColumnsToTable`), so aliases/selected subsets map back to canonical source column names even for read-only connections, views, or tables without a primary key. `utils/foreignKeys.ts::findForeignKeyForColumn` matches Postgres identifiers exactly and SQLite identifiers case-insensitively; composite FK metadata is flattened per column pair.

**Query generation (`utils/foreignKeys.ts`).** For a non-`NULL` cell whose mapped source column is a foreign key, `buildForeignKeyLookupSql` builds a single-row lookup with double-quoted schema/table/column identifiers and `utils/copySql.ts::formatSqlLiteral` for the value: `SELECT * FROM "ref_schema"."ref_table" WHERE "ref_column" = <lossless literal> LIMIT 1;`. Literal encoding keeps `i64` decimal strings (including `i64::MAX`/`i64::MIN`) out of `Number()`, escapes single quotes in strings/JSON by doubling, and uses dialect booleans/bytea/blob literals; `NULL` cells have no lookup.

**Grid and peek UI (`components/results/ResultsGrid.tsx`, `ForeignKeyPeek.tsx`).** Cells with a non-`NULL` FK value show a subtle hover/selected arrow affordance in the grid; `Cmd+Click` or clicking the arrow opens the compact right-side inline peek drawer, and the cell right-click menu adds **Peek Referenced Row** and **Go to Referenced Row in New Tab** (dismissing the peek if needed). The peek drawer runs the generated lookup via `query_execute` with a fresh client-side `queryId` and `rowCap: 1`, shows loading/error/empty states, and renders the returned row as lossless key/value rows. It also fetches FK metadata for the referenced table (from the same cache) and supports nested peeking: FK-valued cells inside the drawer expose the same arrow/`Cmd+Click` navigation with a back button for the peek stack. **Open in New Tab** or the context-menu jump creates a new query tab bound to the same `(connectionId, databaseName)`, populated with the generated lookup SQL, and runs it immediately through `runQueryExecute`. Closing or navigating the drawer cancels any still-running peek query.

### 6.15 Environment / production badges and read-only guardrails

**Connection metadata and UI.** The connection dialog exposes an **Environment** selector (`None`, `Local`, `Staging`, `Production`) and a **Read-only guardrail** toggle. For PostgreSQL the toggle persists `readOnly`; for SQLite it maps to the existing driver-level `readOnly` flag (and forces `createIfMissing = false`). The sidebar connection switcher is a custom listbox that renders a subtle colored dot and pill next to tagged connections (production red/rose, staging amber, local emerald) plus a lock icon for read-only connections. Colors are derived from `environment` in `utils/environment.ts`; no color value is persisted.

**Visual production indicators.** Query tabs bound to a `production` or `staging` connection show a compact `PROD` / `STAGING` pill. The active tab gets a subtle tinted top border using the environment color in place of the default accent line. The editor toolbar shows the same environment pill, adds a compact lock `READ-ONLY` badge when the guardrail is active, and applies a subtle tinted top border for production/staging tabs.

**Editability and execution guardrails.** `useTabEditability` loads the target connection's `readOnly` flag (config or live session) and returns `{ editable: false, reason: "Connection is marked read-only" }` while still resolving relation metadata so read-only result sets can use foreign-key navigation; `editability.ts::resolveEditability` / `resolveTableEditability` accept the same `connectionReadOnly` flag. Before `runQueryExecute` (and `runQueryExplain` when PostgreSQL `ANALYZE` would execute the statement) sends SQL to a read-only connection, it checks `utils/sql.ts::isReadOnlySql`. Clearly read-only statements (`SELECT`, `SHOW`, `VALUES`, `TABLE`, read-only `WITH`, non-analyze `EXPLAIN`) run normally. Any non-read-only statement (including `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `CREATE`, `MERGE`, mutating CTEs, `PRAGMA` writes, and `EXPLAIN ANALYZE` over writes) triggers `stores/readOnlyGuard.ts::requestConfirmation`, which renders the app-wide `ReadOnlyConfirmationModalHost` showing the SQL and `Cancel` / `Run Anyway` actions. Cancel leaves the tab and connection untouched; Run Anyway proceeds through the normal single-statement execution path. `ReadOnlyConfirmationModalHost` is mounted in `App.tsx`, so sidebar/Quick Switcher/workbook execution paths are covered too. The backend keeps `SQLITE_OPEN_READ_ONLY` enforcement intact; the PostgreSQL session-level `default_transaction_read_only` setting rejects writes that bypass the UI (or are confirmed with Run Anyway).

### 6.16 Column quick-filter bar

**Pure query rewriting (`utils/quickFilter.ts`).** `analyzeQuickFilterQuery` / `buildQuickFilterSql` (also exported as `applyQuickFilter`) accept a simple single-table `SELECT` and a user-entered `WHERE` expression. The helper conservatively tokenizes SQL (skipping strings, quoted identifiers, line/nested block comments, and dollar-quoted bodies) and rejects CTEs, `DISTINCT`, `JOIN`s, comma/multi-table `FROM`s, derived tables/table functions, `GROUP BY`/`HAVING`/`WINDOW`, set operations (`UNION`/`INTERSECT`/`EXCEPT`), `SELECT`-list subqueries, and multi-statement input. On an eligible query it injects a top-level `WHERE` or replaces the existing top-level `WHERE` while preserving trailing clauses (`ORDER BY`, `LIMIT`, `OFFSET`, `FETCH`, `FOR`), comments, and a trailing semicolon. A blank filter removes the top-level `WHERE` (or leaves a query without `WHERE` unchanged); `buildTableQuickFilterSql` provides the same rewriting from quoted relation metadata (schema/table/columns/order/limit/offset) for sidebar double-click opens. Top-level semicolons, extra clauses, unbalanced parentheses, and unterminated strings/comments in the filter expression are rejected inline.

**Results bar (`components/results/QuickFilterBar.tsx`, `ResultsPane.tsx`).** A compact single-line bar with a leading `WHERE` label renders directly above the results grid whenever the tab has an executed statement. Its input uses the placeholder `Filter (e.g. status = 'active' AND id > 10)`; `Enter` applies the expression, updates the tab SQL, and immediately re-runs it through `runQueryExecute` against the active tab's `(connectionId, databaseName)`. A clear (`×`) button removes the applied filter and re-runs the stored unfiltered base query; an invalid filter shows an inline reason without executing. The filter icon button focuses/selects the input, `⌘⌥F` focuses it globally, and `/` while the results grid is focused dispatches `QUICK_FILTER_FOCUS_EVENT` to focus it as well. For non-simple/non-SELECT statements (or while a query is running) the bar stays visible but disabled with the eligibility reason in its tooltip. Per-tab `quickFilter`, `quickFilterBaseSql`, and `quickFilterHistory` (newest 8) live on `QueryTab` so switching tabs preserves each tab's applied filter; ordinary editor runs reset the active filter/base while keeping history, and quick-filter-triggered runs preserve it via `runQueryExecute(..., { preserveQuickFilter: true })`.

**Column suggestions.** When the active tab's `(connectionId, databaseName)` schema tree already has cached columns for the analyzed target relation (`stores/schemaTree.ts::findCachedRelationColumns`, no extra RPC), the input's `<datalist>` offers quoted-as-needed column names with type/PK/NOT NULL hints plus recent filter expressions from that tab's history.

### 6.17 SQL formatter

**Formatter helper (`utils/formatSql.ts`).** `formatSql(sql, driver)` wraps the frontend `sql-formatter` library, mapping `DbDriver` to its dialect (`postgres` → `postgresql`, `sqlite` → `sqlite`) with compact defaults: uppercase keywords, two-space indentation, and clause line breaks (`linesBetweenQueries: 1`). PostgreSQL parameter configuration preserves `:name` placeholders and `$1` positional parameters; SQLite additionally preserves `$name`/`$1` parameters alongside its default `?NNN`, `:name`, and `@name` forms. PostgreSQL `$$ ... $$` and `$tag$ ... $tag$` dollar-quoted bodies are tokenized as strings and kept verbatim. On the first line of any formatter error, `formatSql` returns `{ sql: originalInput, error }` with a concise single-line message (capped at 180 characters) so the caller can show a non-blocking notice without ever replacing the editor contents.

**Editor integration (`components/editor/SqlEditor.tsx`).** The toolbar has a compact `Format` button, `⌘⇧F` is bound in the CodeMirror keymap and app action routing (Query menu `Format SQL`), and all paths funnel through a local `createActionGate` so the native menu event and keybinding cannot double-format. With a non-empty selection the selected text is formatted; otherwise the entire editor buffer is formatted. A successful result replaces exactly the selected range or full document in one CodeMirror transaction (preserving selection over the formatted range when a selection was active), so one `⌘Z` undoes the whole format. Parse/format failures leave the document untouched and show a dismissible, auto-hiding inline alert in the editor.

### 6.18 User-supplied parameter binding (`:name` / `$1`)

**Detection (`utils/params.ts`, `util/sql.rs`).** `detectParameters(sql)` scans the single statement with the same lexer rules as statement extraction, skipping strings, quoted identifiers, line/nested block comments, and PostgreSQL dollar-quoted bodies; it ignores `::` casts and `:=` assignments. It returns ordered, deduplicated named `:name` and positional `$1` placeholders as `{ kind, token }` descriptors (`token` is the canonical `QueryParam.name`). Rust mirrors the scanner (`find_placeholders` / `placeholder_occurrences`) so frontend and backend agree on placeholder sets; Rust validates missing/duplicate/unknown/invalid bindings before claiming a connection query slot.

**Prompt UI (`components/editor/ParameterPromptModal.tsx`, `stores/queries.ts`, `hooks/useQueryExecution.ts`).** When `runQueryExecute` (from Run or `⌘↵`) detects parameters and no bindings were supplied, it opens a compact modal instead of executing. Each placeholder has a type selector (`Text`, `Integer`, `Decimal/Float`, `Boolean`, `NULL`, `JSON`) and a value input. `Integer` stays lossless via `BigInt` validation/range check and sends `CellValue::I64` as a canonical decimal string (never JS `Number()`); `Decimal/Float` sends a finite `f64`; `Boolean`, `NULL`, `Text`, and `JSON` map to their `CellValue` variants. Inputs pre-fill from `QueryTab.parameterValues`, an in-memory per-tab map keyed by placeholder token that is updated on submit, so re-running a workbook query or the same tab keeps last-used values. `Enter` validates and runs; `Esc` (or Cancel) closes the prompt without executing. `EXPLAIN` and parameter-free statements do not prompt. On submit the modal closes, saves the tab's values, and re-enters `runQueryExecute` with `QueryParam[]` so read-only confirmation, connection/database targeting, cancellation, history, and streaming events follow the normal query path unchanged.

**Execution.** `QueryRequest.params` carries `QueryParam { name, value }` where `name` is the canonical token (`:name` or `$1`) and `value` is a lossless `CellValue`. `util/params.rs::prepare_query` validates the binding set and rewrites every placeholder occurrence to sequential driver slots in first-appearance order (`$1…` for PostgreSQL, `?1…` for SQLite); repeated `:name` occurrences share one slot. PostgreSQL binds values via `PgCellParam` (text-format `ToSql`) in `client.query_raw` extended protocol; SQLite binds `SqliteCellParam` via `rusqlite::params_from_iter`. Values are never string-interpolated. Parameterized PostgreSQL queries use extended-protocol binary results; unsupported output OIDs fall back to UTF-8 text decoding, while parameter-free queries keep the existing simple-query text fallback. `params: None` leaves SQL byte-for-byte untouched.

### 6.19 DDL viewer ("View DDL…")

**Schema tree entry point (`components/schema/SchemaTree.tsx`).** Right-clicking a `table`, `view`, `materializedView`, `index`, or `trigger` node opens the context menu with **View DDL…** (relations also keep `Export Table Data…` and `Query SELECT * LIMIT 100`; indexes/triggers show only View DDL…). Context-menu coordinates remain viewport-clamped and dismiss on outside click, `Esc`, resize, or scroll, and switching connection/database closes any open DDL viewer.

**DDL modal (`components/schema/DdlViewerModal.tsx`, `stores/schemaTree.ts::getDdl`).** The modal requests `schema_get_ddl(connectionId, databaseName, nodeId)` through the per-`(connectionId, databaseName)` schema operation queue so the DDL lookup serializes with other schema RPCs and participates in the `waitForSchemaOperations` query barrier. Loading shows a spinner; failures (catalog lookup or `connectionBusy`) render the structured `ErrorBanner` with Retry. The loaded DDL is displayed in a syntax-highlighted, read-only CodeMirror 6 SQL editor using the same theme/highlighting as the query editor (PostgreSQL vs SQLite dialect chosen from the connection driver). Footer actions are **Copy SQL** (clipboard with inline Copied/failure feedback) and **Open in New Tab**, which creates a new query tab bound to the same `(connectionId, databaseName)` containing the DDL text (titled `<object> DDL`) for editing into a migration script, then closes the modal.

### 6.20 Live Session / Lock Viewer (`pg_stat_activity`)

**Backend (`db/postgres/session.rs`, `commands/session.rs`, `state.rs`).** `pg_list_sessions` runs against a dedicated PostgreSQL monitoring connection stored in `ConnectionManager.monitors` (keyed like live sessions by `(connection_id, database)`) so it keeps working even when the user's own session is busy with a long query; monitor connections are lazily opened using saved metadata + Keychain credentials and closed by `disconnect`, `delete_connection`, and `shutdown`. The list query reads `pg_catalog.pg_stat_activity` for all visible databases (optional `databaseName` selects the connection database used for inspection), casts `client_addr` to text, computes exact millisecond durations from `COALESCE(query_start, xact_start, backend_start)`, detects `pg_blocking_pids` support via `pg_proc` and falls back to `ARRAY[]::integer[]`, and excludes only the monitoring backend itself. Rows are ordered blocked first, then active, then `idle in transaction*`, then longest-running. SQLite connections return `unsupported`. `pg_cancel_backend` / `pg_terminate_backend` validate a positive PID and invoke the corresponding PostgreSQL functions via bound parameters on the monitor connection; PostgreSQL permission errors keep their SQLSTATE and surface as `queryFailed` (`42501` gets inline permission guidance in the UI).

**Frontend (`components/sessions/SessionsModal.tsx`, `components/layout/Sidebar.tsx`, `utils/sessions.ts`, `api/sessions.ts`).** A **Sessions** button appears next to **Disconnect** in the sidebar only for connected PostgreSQL connections. It opens a wide modal with a compact sortable table (`PID`, color-coded `State` pill, `Duration`, `User`, `Database`, `App`, `Wait / Blocking PIDs`, truncated `Query`, per-row `Cancel`/`Terminate` actions). Clicking a row reveals the full SQL text and session metadata. Waiting/blocked sessions are red, `idle in transaction` is amber, active is green, and plain idle is muted. Controls: **Refresh**, auto-refresh (`Off` / `2s` / `5s`; timer is cleared on unmount so it pauses when the modal closes), **Hide idle** (on by default; only plain `idle` rows are hidden, `idle in transaction` is retained), and a case-insensitive filter over user, database, app, and query text. `utils/sessions.ts` holds the pure filtering/sorting/formatting/tone helpers. **Cancel** calls `pg_cancel_backend`; **Terminate** first opens a dedicated confirmation modal (replacing the table view; `Esc` returns to the list) that shows the target PID/state/user/database/app/duration/query and prominently warns for `production` connections and read-only connections before calling `pg_terminate_backend`. Errors render inline through `ErrorBanner`; SQLSTATE `42501` adds a note that inspecting/cancelling other roles requires a superuser or `pg_signal_backend` membership.

### 6.21 SSH Tunneling for PostgreSQL

**Configuration and secrets.** PostgreSQL `ConnectionConfig` variants carry an optional `ssh: SshConfig | null` with `enabled`, `host`, `port` (default `22`), `username`, `authMethod` (`key` / `password` / `agent`), and `privateKeyPath`. Legacy `connections.json` files without `ssh` deserialize as `None`. Non-secret SSH metadata is persisted in `connections.json`; the SSH password or private-key passphrase is stored only in the macOS Keychain under account key `ssh:<connection_id>` via `keyring` and is passed separately through `save_connection` / `test_connection` (`sshSecret` / `sshSecretOverride`). The connection dialog keeps these secrets in local component state only and never writes them to the draft config or Zustand store.

**Tunnel implementation (`db/postgres/ssh.rs`).** Tunnels use the native macOS `/usr/bin/ssh` client (Option A, no extra SSH dependency) with:

- an ephemeral loopback port reserved by binding `127.0.0.1:0` and released for `ssh -N -L [IP_ADDRESS]:<local_port>:<db_host>:<db_port>`; the target PostgreSQL host/port in `-L` is IPv6-bracketed safely;
- `-o ExitOnForwardFailure=yes`, `-o ServerAliveInterval=30`, `-o ServerAliveCountMax=3`, `-o ConnectTimeout=<seconds>`, and `-o NumberOfPasswordPrompts=1`;
- auth-method-specific flags: `agent` uses `BatchMode=yes` + `PreferredAuthentications=publickey` and inherits `~/.ssh/config`/ssh-agent/Keychain keys/hardware keys; `key` uses `-i <privateKeyPath>` + `IdentitiesOnly=yes`; `password` disables pubkey and enables password/keyboard-interactive; key/password auth with a supplied secret disables `BatchMode` so askpass can run.
- When a password or key passphrase is supplied, a short-lived `0700` askpass helper script (containing no secret) is created in a random temp directory and referenced with `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`; the secret itself is passed only through the child process environment (`DBLOON_SSH_SECRET`), never on argv or disk. The helper directory is removed on drop/shutdown.

`SshTunnel::start` waits for the ssh child to authenticate and accept a loopback connection before returning; any early exit, spawn error, local bind error, or timeout kills/reaps the child and removes temporary files before returning `AppError` with code `connectionFailed`. Error messages are sanitized (secrets redacted) and classified for host-key mismatch, authentication failure, local port bind failure, unreachable bastion/DNS, and private-key load errors; optional `detail`/`hint` fields carry sanitized guidance. Invalid SSH host/port/username/key paths are rejected as `invalidRequest` before spawning.

**Lifecycle and reuse.** `ConnectionManager` keeps one cached `SshTunnel` per `connection_id` (`ssh_tunnels` map guarded by a short std mutex; creation is serialized by an async start lock so concurrent lazy database opens cannot spawn duplicate ssh children). The tunnel's fingerprint covers bastion settings plus the target PostgreSQL host/port; an incompatible or dead tunnel is shut down and replaced. Every lazy per-database session and every monitoring connection opened under the same `connection_id` reuses that tunnel's local port, and `db/postgres/connect.rs` points `tokio-postgres` at `[IP_ADDRESS]:<local_port>` while keeping the configured TLS mode/root certificate and original hostname context. `test_connection` always starts a temporary tunnel (never registered in `connection_manager.ssh_tunnels`) and drops it after the probe completes, on both success and error.

**Cleanup guarantees.** `SshTunnel` owns the ssh child and kills + reaps it on drop; `shutdown()` is idempotent. `disconnect` and `delete_connection` close all user/monitor sessions and then kill/remove the connection's tunnel. Session invalidation or a failed PostgreSQL open closes the tunnel if no live session/monitor remains for that connection. `ConnectionManager::shutdown` (window close/exit) drains all cached tunnels and kills each child, and failed `SshTunnel::start` paths kill any spawned child. No ssh child or loopback listener outlives its connection session or app shutdown; a dropped session/tunnel leaves no askpass directory behind.

**UI.** The connection dialog has a collapsible **SSH Tunnel** section for PostgreSQL with a **Use SSH tunnel** toggle, bastion `Host`/`Port` (default 22)/`Username`, auth selector (`SSH Agent`, `Private Key`, `Password`), native private-key file picker via `tauri-plugin-dialog` (`dialog:allow-open`), and optional passphrase/password fields. The sidebar connection switcher shows a subtle `SSH` badge for connections with `ssh.enabled`.

### 6.22 Table import and server-side COPY

**Backend flow (`commands/import.rs`, `state.rs`, `db/import.rs`, `db/postgres/import.rs`, `db/sqlite/import.rs`).** `table_import` is the only import entry point; it validates the request and source file, resolves/opens the target `(connectionId, databaseName)` session, rejects read-only connections (`session.info.readOnly`, covering SQLite's driver flag and PostgreSQL's guardrail) with `invalidRequest`, then claims the session's single execution slot via the same busy/active-query registry used by queries and exports. Registering `queryId` before driver work starts means `query_cancel(queryId)` works throughout streaming, COPY, and transactional inserts; the RAII guard releases the slot on success, error, cancellation, or panic. Progress is emitted through the internal callback bridge to `Channel<ImportProgress>` (throttled by ~500 rows or ~120 ms plus a final event), and the driver returns `ImportDriverOutcome` wrapped into `ImportResult`.

**Parsing and preview (`db/import.rs`).** CSV is parsed incrementally with an RFC 4180 byte state machine (quoted fields with doubled quotes, embedded delimiters/newlines/CRLF, UTF-8 validation, BOM stripping, blank-line skipping, single-character delimiter with `\t` alias). Unquoted empty fields map to `NULL`; quoted `""` maps to empty string, matching the export convention. JSON is streamed from a top-level array through `serde_json`'s sequence visitor (stopping early for preview via a sentinel error after `limit + 1` rows), and JSONL is read line by line; objects are not loaded beyond one row at a time, nested arrays/objects become compact JSON strings, and preview unions detected keys. `import_preview_file` validates the path and returns columns, up to `limit` sample rows (default 20, max 100), and `truncated` without reading the rest of the file. Import mapping selectors pick CSV columns by 0-based `sourceIndex` or JSON/JSONL object keys by `sourceName`; skipped or missing fields become `NULL`. Target columns must be non-empty and unique.

**PostgreSQL (`db/postgres/import.rs`).** Every import runs inside an explicit `BEGIN`/`COMMIT`; any error (or cancellation before commit) issues `ROLLBACK`. For CSV with `mode = useCopy` and `onError = rollback`, mapped rows are re-encoded as COPY CSV (unquoted empty = NULL, every non-NULL value doubled-quoted/escaped) and streamed in 64 KiB `Bytes` chunks into `client.copy_in` for `COPY "schema"."table" ("col1", ...) FROM STDIN WITH (FORMAT csv)`, using `sink.finish()` to obtain the server row count. Otherwise rows arrive in bounded batches from a `spawn_blocking` parser over a bounded `tokio::sync::mpsc` channel and are executed with one prepared parameterized `INSERT INTO ... VALUES ($1, ...)` using `PgImportParam` text-format bind parameters (server infers target types, preserving exact numeric/JSON/boolean text). Skip mode wraps each row in a `SAVEPOINT dbloon_import_row`, rolls back to it on statement error, and releases it on success; row errors are counted as skipped. COPY is never used for skip mode, JSON/JSONL, or SQLite so every failure semantics stays explicit.

**SQLite (`db/sqlite/import.rs`).** A `spawn_blocking` task installs the same progress-handler cancellation guard as query execution, opens one `rusqlite::Transaction`, prepares a single `INSERT INTO ... VALUES (?1, ...)` statement, and streams mapped rows through it with `SqliteImportParam` (NULL, integer, real, text, transient blobs/integers for JSON booleans; CSV text relies on SQLite affinity). Rollback mode returns the first row error with `Import failed at row N` context and drops/rolls back the transaction so no rows persist. Skip mode uses per-row savepoints (`ROLLBACK TO` on error) and commits the remaining rows. Cancellation checks the shared flag before each row and relies on the progress handler (`SQLITE_INTERRUPT`) to abort long statements; the transaction is rolled back and `ImportResult.canceled = true` is returned with zero imported rows.

**Frontend workflow (`components/schema/SchemaTree.tsx`, `components/schema/ImportTableModal.tsx`).** Base-table (`kind === "table"`) right-click menus add **Import Data…** (views/materialized views do not). The modal loads target columns via `schema_get_relation_info`, then presents three compact steps: (1) native macOS Open dialog (`chooseImportSourceFile`), format picker CSV/JSON/JSONL with extension inference, CSV header toggle and delimiter, debounced `import_preview_file` preview/error state; (2) source-to-target column mapping with case-insensitive one-to-one auto-mapping and per-source dropdowns (Skip + target types, already-used targets disabled); (3) mapped sample table of the preview rows, error-handling selector (`rollback` / `skip`), and for PostgreSQL CSV a **Fast server-side COPY** toggle (shown for all PG CSV, disabled/unchecked when skip mode requires INSERTs). Running generates a client UUID `queryId`, invokes `table_import` with a `Channel<ImportProgress>`, disables navigation/close, shows live `rowsProcessed` and elapsed timer, and exposes **Cancel Import** wired to `query_cancel(queryId)`. Completion shows imported (and skipped) counts, elapsed time, whether COPY or INSERT was used, or a canceled/rolled-back summary, with **Preview Table** opening `SELECT * ... LIMIT 100` in a new tab; failures render the structured `AppError` inline via `ErrorBanner` and allow going back or retrying.

### 6.23 Virtual columns for JSON/JSONB

**Lossless JSON path helper (`src/utils/jsonPath.ts`).** A pure recursive-descent JSON parser (`parseJsonLossless`) preserves source lexemes for numbers/containers so 64-bit integers and high-precision decimals never pass through JS `Number()`. Helpers extract nested values by object-key/array-index path segments (`extractJsonPath`, `extractJsonPathFromNode`), format lossless display values (`formatJsonPathValue`, `formatJsonNodeDisplay`, `formatJsonPathLabel`), and convert extracted values to grid `CellValue`s (`jsonNodeToCellValue`, `extractJsonPathCell`): signed 64-bit integers become `i64`, other numbers remain exact `text`, and arrays/objects keep their raw JSON text. Dialect-aware SQL path formatters emit PostgreSQL expressions (`col -> 'customer' ->> 'tier'`, using `->` for intermediates, `->>` for the final segment, and integer array indices) and SQLite expressions (`json_extract(col, '$.customer.tier')`, bracket array indices and quoted labels for non-simple keys) via `formatJsonSqlPath(driver, column, path)`.

**Inspector tree and promotion (`components/results/CellInspector.tsx`).** For `json` cells and valid-JSON `text` cells, the inspector renders an interactive collapsible lossless tree (root expanded, nested containers expandable by click). Every non-root key/index node exposes two quick actions: **Promote to column**, which calls the active tab's store action to append a client-side virtual column; and **Copy SQL path**, which copies the dialect-aware expression above using the active connection driver and original source-column name. Invalid JSON falls back to the raw text view; existing raw cell copy remains available. Inspecting a virtual column carries its base path so nested promotion/copy composes full source paths.

**Virtual grid columns (`types/ui.ts`, `stores/queries.ts`, `components/results/ResultsGrid.tsx`).** `QueryTab.virtualColumns` stores `{ id, sourceColumnIndex, sourceColumnName, path, name }` per tab; columns are in-memory only (never persisted in workspace metadata) and are cleared whenever a new query runs (`beginQuery`/started event) or removed via the column header `×`. The grid appends virtual columns after real result columns, derives each cell live from the loaded source row's JSON/text cell (including staged base-row edits and draft-row source values) without re-querying, and renders a subtle muted `JSON` badge with a path/SQL tooltip plus italic header name. Virtual columns participate in sorting, cell selection, keyboard navigation, and all row/value copy formats (TSV/CSV/JSON) just like real columns; they are read-only and excluded from editability/SQL-copy column mappings. Display/sort values come from lossless extraction (`i64` sorts via `BigInt`, other numbers/decimals remain exact text).

### 6.24 Opt-in column profiling and local click-to-filter

**Pure profiler and filter helper (`src/utils/columnProfile.ts`).** `profileColumn(column, rows, columnIndex)` / `profileCellArray(column, cells)` compute client-side stats from the currently loaded result rows only: `totalCount`, `nullCount`, `nullPercent`, non-NULL `distinctCount`, a clickable `nullBucket`, and `min`/`max` (numeric `i64` extremes use `BigInt`, never string or `Number` ordering). Non-numeric text/bool/enum-style columns and any column with at most ~15 distinct values also get `topValues` (top 5 non-NULL values with count and percentage of all rows, sorted by count descending); numeric columns (`i64` or `f64`) additionally get an 8-bucket histogram with range bounds (fewer buckets for tiny integer spans or a single f64 value). Distinct/bucket keys for long strings are capped with a length + FNV-style hash, while `bytes` and oversized text/json values are omitted from top-value candidates (`skippedTopValueCount`) so the map and popover never retain/display bloated payloads. `createColumnProfileCache` / `getCachedColumnProfile` cache profiles per `(resultVersion, columnIndex)` and clear the cache whenever the result version changes (new query, new batch, or new columns). `filterRowIndices` / `matchesLocalFilters` / `filterValuesEqual` implement exact `CellValue` matching (including `NULL`, `i64` decimal strings, bool, and floats) with AND semantics across layers.

**On-demand popover and inline bars (`components/results/ResultsGrid.tsx`, `ColumnProfilePopover.tsx`).** Profiling is strictly opt-in and never runs when a query finishes. Every base/virtual column header exposes a subtle stats icon on hover; clicking it profiles only that column (cached thereafter) and opens a compact Snowflake-style fixed popover showing NULL %, distinct count, min/max, clickable NULL/top-5 value bars with counts and percentages, and a numeric histogram. The results toolbar adds a per-tab **Profile** toggle (default off, remembered while the tab lives, including across new runs); when enabled, a tiny stacked or histogram strip renders at the bottom of each *visible* column header. Visible columns are derived from the grid's horizontal scroll viewport (plus resize observer) so off-screen columns are never profiled; the cache is invalidated when a new query/batch/column set changes the result version. The opt-in toggle and cache never affect query execution or result transport.

**Click-to-filter local chips (`stores/queries.ts`, `LocalFilterStrip.tsx`).** Clicking a popover value row/bar (including `NULL`) applies an instant local client-side filter over the loaded result rows (`QueryTab.localFilters`, one filter per column; clicking the active value again or `×` removes it). Active filters are ANDed and reduce the grid's visible row indices without any SQL rewrite or database round-trip; sort order, selection, edits, copy, and row numbers continue to use original row indices. A slim strip above the grid shows active filter chips (`column = value` / `column IS NULL`) with a one-click `×` per chip, a `Clear` action, and `filtered of total` row counts. Local filters are per-tab in-memory state and are cleared whenever a new query starts (`beginQuery`); the profile bar toggle remains per tab.

### 6.25 Query-Your-Results (in-memory SQLite Local SQL)

**Backend (`state.rs::LocalResultStore`, `commands/local_results.rs`).** `ConnectionManager.local_results` holds a bounded map of `snapshot_id` → `Arc<Mutex<rusqlite::Connection>>` where each connection is created with `Connection::open_in_memory()`. `result_snapshot_create` builds `CREATE TABLE "results"` with double-quoted column identifiers matching `ColumnMeta.name` (embedded quotes doubled), assigns lossless storage-class affinities based on the supplied `CellValue` variants (`i64`/`bool` → `INTEGER`, `f64` → `REAL`, `bytes` → `BLOB`, `text`/`json` → `TEXT`; mixed classes use no-coercion BLOB affinity and all-NULL columns infer from `typeName`), and inserts all rows in a single transaction through one prepared `INSERT INTO "results" VALUES (?1, ...)` statement. `i64` decimal strings are parsed with Rust `parse::<i64>()` (never through `f64`), bools bind as `1`/`0`, bytes decode from base64, JSON stays raw text, and `Null` binds SQL `NULL`. `result_snapshot_query` validates exactly one statement, allows only read-only leading keywords (`SELECT`/`WITH`/`VALUES`), rejects DML/DDL/ATTACH/PRAGMA and multi-statement input as `invalidRequest`, verifies `Statement::readonly()` inside `spawn_blocking`, and decodes rows through the existing `db/sqlite/value.rs::decode_row` using `DEFAULT_ROW_CAP`/`MAX_ROW_CAP` and the same row-cap truncation semantics. `result_snapshot_drop` removes the entry and frees the connection; `shutdown()` clears all snapshots, and insertion evicts the oldest snapshot when the 16-snapshot bound is exceeded.

**Frontend (`stores/queries.ts`, `api/localResults.ts`, `components/results/LocalSqlBar.tsx`, `ResultsPane.tsx`, `ResultsGrid.tsx`).** The results toolbar adds a compact **Local SQL** toggle, enabled only when the tab has loaded rows (`columns.length > 0 && rowCount > 0`) and no remote query is running. Opening it is lazy: zero snapshot IPC occurs until the user clicks it. The store then calls `result_snapshot_create` once per `(tabId, resultVersion)` using the tab id as `snapshot_id` and the currently loaded remote columns/rows (`tab.batches`), deduplicating concurrent creates. A slim single-line SQL bar appears above the grid pre-filled with `SELECT * FROM results `; `⌘↵` (or **Run**) invokes `result_snapshot_query` with `rowCap: null` while the input is disabled only during a local run. When a result exists, the grid renders the local columns/rows (read-only, with local editing/export disabled), and the bar shows a subtle badge such as `Local · 42 rows · 1.2ms` (plus `truncated` when capped) with **Reset**, which clears the local result and restores the original remote rows/columns without re-querying. Closing the bar/toggle exits Local SQL mode and calls `result_snapshot_drop`; the store also drops snapshots and resets `localSql` state whenever `beginQuery` starts a fresh remote query (incrementing `resultVersion`) or `closeTab` closes the tab. Snapshot creation failures and query errors render inline in the bar; local query errors never replace the original remote result state.

### 6.26 Watch mode (`tail -f` live change highlighting)

**State and UI (`types/ui.ts`, `stores/queries.ts`, `hooks/useWatchMode.ts`, `components/results/ResultsGrid.tsx`).** Every tab carries an in-memory watch state `{ enabled, intervalMs: 1000 | 2000 | 5000 | 10000, lastTickAt, pausedReason }` and `watchHighlights` (`changedCells: Set<row:col>`, `addedRows: Set<row>`, `removedCount`, `generation`); neither is persisted to workspace files. The results toolbar adds a compact **Watch** toggle with a `1s` / `2s` / `5s` / `10s` interval picker. When active it shows a pulsing dot and `Watching · <interval>` status; a paused watch shows an amber indicator with the pause reason. The toggle is disabled with an explanatory tooltip for statements that are not read-only (`SELECT` / `WITH ... SELECT` / `VALUES`), and for parameterized statements run without saved bindings. Watch refreshes reuse the tab's last executed SQL and last `QueryParam[]` bindings.

**Safety guardrails.**

- **Read-only only.** `watchBlockedReason` uses `isReadOnlySql` and rejects mutating `INSERT`/`UPDATE`/`DELETE`/DDL, mutating CTEs, and `EXPLAIN ANALYZE` writes before a timer or request is created. The store also enforces the same guard on `setWatchEnabled`.
- **Never overlap.** The hook (mounted once in `App`) schedules one recursive timeout per watched tab only after the previous attempt settles. Before firing it skips quietly if the tab or any tab on the same connection is running, or if an export is in flight. Backend `connectionBusy` rejections/events are swallowed without pausing or displaying an error, and Watch never overlaps another user query or schema operation on the connection.
- **Off-history.** Watch requests set `QueryRequest.recordHistory = false`, so automatic polls never append to `history.db`.
- **Auto-pause and cleanup.** A failed watch refresh (other than `connectionBusy`), a manually failed query on the tab, or a disconnected session sets `pausedReason` and removes the timer without replacing existing rows with an error banner; the user can toggle Watch off/on to resume. Timers are cleared on tab close, connection disconnect, and hook unmount. The paused indicator is non-blocking and the old grid remains visible.
- **Preserve grid context.** Refreshes are collected off-store and applied atomically through `applyWatchResult`, which keeps `tab.queryId`, reuses the existing `columns` array reference (and therefore sort/selection/column widths), and never sets `running` or clears rows during the fetch, so scroll position, active sort, selection, and non-empty grid state do not jump or flicker. `resultVersion` increments so caches/local snapshots invalidate lazily.

**Diff and highlighting (`utils/rowDiff.ts`).** `diffResultRows` is a pure helper over `(prevColumns, prevRows)` and `(nextColumns, nextRows)`. When primary-key result indices are available (resolved lazily from `analyzeSelectForEditing` + `getRelationInfo`/`mapResultColumnsToTable` schema metadata), rows are matched by a composite key of exact raw `CellValue` serialization — `i64` stays an exact decimal string and is never coerced through `Number()`. Otherwise it falls back to positional matching only when result column names/order match; mismatched columns treat all next rows as added. Output is bounded to one O(rows × columns) pass: `changedCells` (`rowIndex:colIndex` keys in the next snapshot), `addedRows` (next row indices with no previous match), and `removedCount`. Changed cells and added rows receive alternating CSS keyframe classes (`grid-cell-watch-changed-a/b` amber, `grid-row-watch-added-a/b` green, ~1.2s fade-out) so repeated refresh flashes restart cleanly; the hook clears `watchHighlights` after ~1.25s so idle grids stay unhighlighted.

## 7. Data-safety invariants to test

- `CellValue` serialization tests: `INT8::MAX`/`MIN`, arbitrary-precision `NUMERIC`, SQLite `i64::MAX`/`MIN` must appear as JSON **strings** inside tagged cells, never JSON numbers.
- `F64` serialization rejects/reroutes non-finite values to `Text`; `Json` is passed through as raw text; `Bytes` round-trips base64.
- TypeScript wrappers compile against the checked-in generated bindings; `utils/cell.ts` never calls `Number()` on `I64`, `rowsAffected`, or `Json` numeric fields.
- Unrecognized PostgreSQL OID test: a query selecting an extension type (e.g. `citext`, `ltree`, or `vector` when installed) returns `CellValue::Text` rather than failing at `prepare`; supported types still use strict decoders.
- SQLite single-statement test: `SELECT 1; SELECT 2` is rejected as `invalidRequest` even though `prepare` would accept the first statement; `SELECT 1; -- trailing comment` and a trailing semicolon are accepted.
- Query-Your-Results snapshot tests (`state.rs`, queries store): `result_snapshot_create` preserves `i64::MAX`/`i64::MIN` as exact integers and round-trips `f64`/text/JSON/bytes/NULL storage classes; `GROUP BY` aggregation, CTEs, and window functions run against `results`; `NULL` filtering/counting works; `INSERT`/`UPDATE`/`DELETE`/`DROP`/`CREATE`/`ALTER`/`ATTACH`/`PRAGMA`, mutating CTEs, multi-statement input, and empty SQL are rejected as `invalidRequest` without damaging the snapshot; `result_snapshot_query` enforces row caps/truncation; `result_snapshot_drop` is idempotent and frees the snapshot, `shutdown` clears snapshots, the 16-snapshot cap evicts the oldest, and the frontend lazily creates one snapshot per `(tabId, resultVersion)` and drops it on exit/new query/tab close.
- Frontend numeric test: sorting `I64` values uses `BigInt`, not string/`Number`, and values beyond `Number.MAX_SAFE_INTEGER` retain their order and exact display.
- Cancellation tests: long `pg_sleep` query cancels via `CancelToken`; SQLite long recursive query cancels via `InterruptHandle`/progress handler; cancelled query yields `Finished { canceled: true }` and later queries on the same connection still work if the connection remained healthy.
- Row-cap tests: result with exactly cap rows is not truncated; cap + 1 rows yields `truncated: true`, no extra row, and a clean connection for the next query; PostgreSQL mutating `RETURNING` statement aborted at cap does not leave partial changes.
- Streaming tests: `started` precedes batches, batch indices are contiguous, no empty batches, exactly one terminal event; webview channel drop cancels and cleans up.
- Concurrent user execute on one connection returns `connectionBusy` (identifying the connection by name); concurrent schema lookups serialize cleanly without `connectionBusy`; a query arriving behind a brief schema operation waits for it; `query_cancel` is idempotent and returns `false` after completion; disconnect during a query cleans up both registry and session.
- Batch-update tests: SQLite integration tests cover multi-row atomic commit, rollback when a stale/missing PK matches 0 rows or a non-unique WHERE matches >1 rows (leaving earlier statements unapplied and the connection usable), and exact `i64::MAX`/`i64::MIN` round-tripping; generated preview SQL matches backend quoting/placeholder/parameter ordering.
- Editability tests: single-table SELECT + full PK detection, rejection of JOIN/GROUP BY/DISTINCT/UNION/CTE/aggregate/target-list subquery queries, composite PK coverage, view/no-PK read-only reasons, read-only connection guardrail reason (`Connection is marked read-only`), alias/star mapping, and SQLite case-insensitive catalog matching.
- Environment / read-only guardrail tests: legacy `connections.json` without `environment`/`readOnly` deserializes with defaults (`none`/`false`) and saving persists the new fields; read-only guard classification covers `INSERT`/`UPDATE`/`DELETE`/`DROP`/`ALTER`/`TRUNCATE`/`CREATE`/mutating CTEs/`EXPLAIN ANALYZE` writes while read statements pass; `runQueryExecute` blocks mutating SQL behind the pending confirmation and only invokes `query_execute` after explicit `Run Anyway` confirmation.
- Staged-edit tests: edit add/overwrite/revert/discard/row-revert, BigInt integer validation, raw JSON/decimal preservation, and per-row diff/SQL preview parameter ordering.
- Explain parser tests: EXPLAIN SQL wrapping (ANALYZE/BUFFERS vs plan-only PostgreSQL, SQLite EXPLAIN QUERY PLAN); PostgreSQL JSON tree normalization including complete self-time/time% and >10× row-mismatch flags; SQLite `id`/`parent` tree reconstruction and SCAN/SEARCH classification; malformed input fallback to raw plan text; explain state retained separately from grid results.
- Quick-filter tests: WHERE injection/replacement/clearing, ORDER BY/LIMIT/OFFSET preservation, quoted strings/identifiers/comments/dollar bodies with embedded keywords and semicolons, complex-query rejection (CTE/JOIN/GROUP BY/UNION/target-list or FROM subqueries), filter validation, and table-metadata query building.
- Query-history tests: `history.db` insert/list newest-first ordering, case-insensitive substring search with literal `%`/`_` escaping, connection filter, limit clamping, retention pruning beyond the cap, large-SQL truncation, delete/clear, automatic recording of `query_execute` success/failure outcomes in the app config directory, and `record_history = false` Watch refreshes being omitted.
- Watch-mode tests (`utils/rowDiff.test.ts`, query store): PK-keyed row matching across reorderings and composite keys, exact `i64` key/value comparison without `Number()` loss, tagged `CellValue` changes, positional fallback only when column names/order match, added rows/removed counts/unchanged snapshots, read-only enablement guard, atomic result application preserving query identity/columns, and highlight lifecycle cleanup.
- Streaming-export tests: SQLite CSV/JSON/JSONL output preserves `i64::MAX`/`i64::MIN` as exact decimal digits, `NULL` as empty unquoted CSV / JSON `null`, distinguishes empty strings from `NULL`, quotes/escapes commas/quotes/newlines, embeds raw JSON and base64 bytes, streams past `DEFAULT_ROW_CAP` without buffering the full result, cleans up partial temp files on runtime SQL errors and cancellation, and releases the connection slot; formatter/temp-guard unit tests cover JSON/JSONL/CSV edge cases.
- Sidebar multi-database schema tests: per-`(connectionId, databaseName)` tree/column/relation-info cache isolation, instant switching back to cached trees without refetching, per-database search isolation, persisted `selectedDatabaseByConnection`, and database-qualified Quick Switcher relation labels.
- DDL viewer tests: SQLite integration tests verify `schema_get_ddl` returns stored `CREATE TABLE`, `CREATE VIEW`, `CREATE INDEX`, and `CREATE TRIGGER` statements, routes optional `main` database selection, rejects unknown/wrong-kind node IDs with `invalidRequest`, and returns `connectionBusy` while a user query is active; frontend schema-store tests verify DDL lookups are forwarded with the target database.
- Quick-switcher and export UI tests: loaded relation flattening with quoted qualified names, token matching, relation SELECT/paste snippets, export hook success/dialog-cancel/failure/cancel flows, and export status lifecycle in the queries store.
- Full-table export tests: export SELECT builder quoting of schema/table/columns (including embedded quotes), column subsets, optional WHERE/ORDER BY/LIMIT appending and keyword stripping, semicolon/invalid-limit rejection, blank-limit all-rows behavior, and table-export hook success/failure/cancel tracking.
- Table-import tests: SQLite integration tests cover CSV with quoted commas/newlines and quoted-vs-unquoted empty (empty string vs NULL), skipped source columns, JSON array and JSONL imports (booleans/numbers/nested JSON), atomic rollback on STRICT type errors and NOT NULL constraint errors with unchanged table contents, skip-mode savepoint recovery, cancellation rollback, and `import_preview_file` sample/truncation/headerless columns; state-level tests cover progress emission, connection busy rejection, and read-only rejection. Frontend tests cover format inference, case-insensitive one-to-one auto-mapping, mapped preview projection, and COPY eligibility.
- Copy-As SQL tests: lossless literal encoding (`i64::MAX`/`i64::MIN` exact decimals, raw `json`, `''` escaping, PostgreSQL vs SQLite `bool`/`bytes`), schema-qualified/placeholder table names, single-row and multi-row `INSERT`, primary-key and fallback `UPDATE`, exact-row `WHERE` with `IS NULL` and `OR`, and deduplicated `IN (...)` with `NULL` handling.
- JSON virtual-column tests (`utils/jsonPath.test.ts`, queries store): lossless parsing/extraction of nested objects and array indices, missing keys vs explicit `null`, invalid JSON safety, exact large integer/decimal display and cell conversion, PostgreSQL `->`/`->>` vs SQLite `json_extract` path generation, deduplication/removal of per-tab `virtualColumns`, and clearing on a new query run.
- Column profiling and local filter tests (`utils/columnProfile.test.ts`, queries store): NULL %/count and distinct counts, BigInt `i64` min/max and histogram ordering, top-5 frequency/percent ordering, oversized text/json and `bytes` exclusion from top values plus key-length capping, cache hits per `(resultVersion, columnIndex)` with version invalidation, local filter AND/NULL/multi-column matching, and per-tab profile-toggle/local-filter lifecycle (cleared on new query).
- Foreign-key tests: SQLite integration tests verify `PRAGMA foreign_key_list` target table/columns (composite pairs, implicit target PK, quoted identifiers, case-insensitive table lookup); frontend tests cover FK column lookup/mapping, per-scope cache isolation/invalidation, and literal-safe lookup SQL generation including `i64::MAX`, escaped strings/identifiers, dialect booleans, and `NULL`.
- macOS polish tests: menu action id ↔ serialization round-trips, menu event payload parsing, keyboard-to-action mapping, per-action duplicate suppression, window geometry clamping/recentering for disconnected monitors and corrupt-state rejection, and `ConnectionManager::shutdown` cancelling an active query and closing all sessions idempotently.
- Parameter binding tests: frontend `utils/params.ts` covers named `:param`, positional `$1`, deduplication/order, and ignoring `::cast`, `:=`, strings, comments, quoted identifiers, and dollar quotes; Rust unit tests cover placeholder scanning/rewriting and binding validation; SQLite integration tests execute parameterized queries with `i64::MAX`, `NULL`, and quote-containing text, verifying `:name` inside string literals/comments is ignored and missing bindings reject with `invalidRequest`.
- Live session / lock viewer tests: Rust tests verify `pg_list_sessions` / `pg_cancel_backend` / `pg_terminate_backend` reject SQLite connections with a clean `unsupported` error and unknown connections with `connectionNotFound`, and verify `PgSessionInfo` serializes camelCase fields with explicit nulls, `blockingPids`, and string `durationMs`. Frontend tests cover hide-idle filtering (retaining `idle in transaction`), search across user/database/app/query, numeric duration sorting with nulls last, state-tone classification (blocked/waiting, active, idle in transaction, idle), and duration formatting.
- SSH tunneling tests: legacy `connections.json` without `ssh` deserializes cleanly with `ssh = None`; `SshConfig` serialization excludes password/passphrase/secret fields; SSH port/auth-method defaults apply; `build_ssh_args`/validation reject port 0, empty/invalid hosts and usernames, missing key paths, and invalid local/target ports while producing safe `-N -L ...` arguments (including IPv6 bracketing and auth-specific flags); SSH secrets are stored under `ssh:<connection_id>` separately from metadata and database passwords, preserved when omitted, and cleared when disabled/agent/deleted.

## 8. Out of scope

- Keychain migration/export and saved SQL files. Connection management persists non-secret metadata as JSON and saves passwords in the macOS Keychain. Query history is local-only (no sync, export of history, or saved-query library), and the Quick Switcher searches only the currently loaded schema trees and local recent history.
- Multi-statement script execution, parser-based statement splitting, and placeholder syntax beyond `:name` / `$N` (e.g. SQLite `?`/`@name` prompt bindings). Inline editing supports only simple single-table `SELECT`s (no row insert/delete, no binary-cell editing, and no free-form DML builder). EXPLAIN viewing runs through the existing single-statement query pipeline (PostgreSQL JSON plans and SQLite `EXPLAIN QUERY PLAN`); server-side plan management, plan comparison/diffing, and cost-model rewriting remain out of scope.
- Binary-format decoding of PostgreSQL types outside the strict decoder set (these use the text-format fallback to `CellValue::Text` in v1).
- SQLite attached databases, WAL checkpoint management, and non-local filesystems. Cross-platform packaging and auto-update infrastructure are out of scope; macOS `.app`/`.dmg` packaging, signing, and notarization are documented in `PACKAGING.md`.
- User-issued SQL `COPY` / `\copy` statements, notices/listeners, and server-side cursors. Table import supports server-side PostgreSQL `COPY ... FROM STDIN` only through `table_import` (CSV + rollback mode); imports are local CSV/JSON/JSONL files only (no scheduled/background import queue, remote URLs, or resumable uploads). Streaming export remains client-side CSV/JSON/JSONL only.

## 9. Current implementation

- **Backend:** Tauri v2 Rust application with `ConnectionManager` managed state, non-secret connection metadata in `connections.json` under the app config directory, PostgreSQL passwords and `ssh:<id>` secrets in the macOS Keychain via `keyring`, native `/usr/bin/ssh` tunnels for PostgreSQL connections, structured `AppError` responses, shared IPC models with checked-in `ts-rs` bindings, connection environment tags and read-only guardrails, single-statement query execution for PostgreSQL and SQLite with user-supplied lossless parameter binding (`:name` / `$N`), streaming `QueryEvent` batches, per-connection cancellation, live PostgreSQL session/lock inspection with backend cancel/terminate, schema introspection, DDL reconstruction/viewing, foreign-key metadata introspection, safe atomic batch writes (INSERT/UPDATE/DELETE), local query history with per-request history opt-out for Watch, streaming CSV/JSON/JSONL export, CSV/JSON/JSONL table import with preview/mapping, transactional SQLite inserts, and PostgreSQL server-side `COPY ... FROM STDIN`, workspace tabs, and connection-independent workbooks, plus bounded Query-Your-Results in-memory SQLite snapshots (`result_snapshot_create/query/drop`).
- **Frontend:** React + TypeScript + Vite UI with CodeMirror 6 SQL editing, schema autocomplete, and SQL formatting, a virtualized results grid with lossless cell formatting and JSON/JSONB virtual columns (inspector tree promotion + dialect SQL path copy, lossless sorting/copying), opt-in lazy column profiling with on-demand stats popovers, inline visible-header distribution bars and local click-to-filter chips, Watch mode (`tail -f`-style polling of read-only queries with exact PK-diff cell/row flash highlights), connection management with environment badges, read-only guardrails, and collapsible SSH tunnel settings plus sidebar SSH badges, Keychain-backed credential prompts, lazy per-database schema browsing, live PostgreSQL sessions/lock viewer with auto-refresh and confirmation-guarded backend cancel/terminate, inline cell editing with review and atomic commit, foreign-key jump/inline peek navigation, EXPLAIN plan visualization, a `Cmd+K` quick switcher, query history, Copy-as SQL and clipboard formats, full-table export, schema-tree **Import Data…** modal with file picking, case-insensitive auto-mapping, mapped preview, fast PostgreSQL COPY toggle, live progress/cancel, and table preview, a per-tab column quick-filter bar with cached-column suggestions, a lazy Query-Your-Results Local SQL bar over loaded results with row/time badge, Reset, and automatic snapshot cleanup, parameter prompt with per-tab last-used values, persistent tabs, workbooks, and a native macOS menu bar.
- **Desktop integration:** macOS menu actions and shortcuts, persisted window geometry, graceful shutdown that cancels active work, and `.app`/`.dmg` packaging documented in `PACKAGING.md`.
- **Verification:** Rust unit and integration tests cover connection storage, query streaming and cancellation, parameter binding/rewriting, schema introspection, mixed atomic batch INSERT/UPDATE/DELETE writes and rollback, read-only rejection, history (including per-request opt-out), export, table import (CSV quoted commas/newlines, skipped columns, JSON/JSONL, atomic type/constraint rollback, skip-mode savepoints, preview, cancellation, progress, connection busy/read-only), workspace and workbook persistence, local result snapshot fidelity/aggregation/read-only validation/cleanup/caps, menu actions, window state, and graceful shutdown. Vitest tests cover lossless cell handling, JSON path parsing/extraction and virtual-column SQL path formatting, Watch snapshot diffing (PK/composite key, exact i64, positional fallback, added/removed/unchanged), column profiling/local filtering (NULL %, BigInt ordering, top-5 frequencies, oversized/bytes guardrails, cache invalidation, local filters), SQL utilities, parameter detection/input conversion, editability, quick-filter SQL rewriting/validation, staged edits/inserts/deletes, mixed SQL diff previews, Copy-as SQL, SQL formatting (PostgreSQL/SQLite dialects, dollar-quoted bodies, placeholders, graceful fallback), EXPLAIN parsing, quick switcher, export flows, import mapping helpers, Local SQL snapshot lifecycle/drop behavior, tabs, and workbooks.

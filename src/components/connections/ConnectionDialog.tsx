import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  AppError,
  ConnectionConfig,
  ConnectionEnvironment,
  ConnectionTestResult,
  SslMode,
} from "../../bindings";
import { normalizeAppError } from "../../api/invoke";
import { Modal } from "../common/Modal";
import { Icon } from "../common/Icons";
import { Spinner } from "../common/Spinner";
import { useConnectionsStore } from "../../stores/connections";

const SSL_MODES: { value: SslMode; label: string }[] = [
  { value: "disable", label: "Disable" },
  { value: "prefer", label: "Prefer" },
  { value: "require", label: "Require" },
  { value: "verifyCa", label: "Verify CA" },
  { value: "verifyFull", label: "Verify Full" },
];

function defaultPostgres(id: string, name: string): ConnectionConfig {
  return {
    driver: "postgres",
    id,
    name,
    host: "localhost",
    port: 5432,
    database: "",
    username: "",
    sslMode: "prefer",
    sslRootCertPath: null,
    connectTimeoutMs: 5000,
    environment: "none",
    readOnly: false,
  };
}

function defaultSqlite(id: string, name: string): ConnectionConfig {
  return {
    driver: "sqlite",
    id,
    name,
    path: "",
    readOnly: false,
    createIfMissing: true,
    environment: "none",
  };
}

function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="grid grid-cols-[96px_minmax(0,1fr)] items-center gap-2">
      <span className="text-right text-[11px] text-muted">{label}</span>
      <div className="min-w-0">
        {children}
        {hint ? <div className="mt-0.5 text-[10px] text-faint">{hint}</div> : null}
      </div>
    </label>
  );
}

function ConnectionDialogForm({
  mode,
  initialConfig,
}: {
  mode: "create" | "edit";
  initialConfig: ConnectionConfig;
}) {
  const closeDialog = useConnectionsStore((state) => state.closeDialog);
  const saveConnection = useConnectionsStore((state) => state.save);
  const testConnection = useConnectionsStore((state) => state.test);

  const [draft, setDraft] = useState<ConnectionConfig>(() => ({ ...initialConfig }));
  // Password lives only in this component's local state; it is never stored in
  // a Zustand store or persisted on the frontend.
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [testError, setTestError] = useState<AppError | null>(null);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  const title = useMemo(
    () => (mode === "create" ? "New Connection" : `Edit “${initialConfig.name || "Connection"}”`),
    [mode, initialConfig.name],
  );

  const setDriver = (driver: "postgres" | "sqlite") => {
    if (draft.driver === driver) return;
    setDraft(
      driver === "postgres"
        ? { ...defaultPostgres(draft.id, draft.name), environment: draft.environment }
        : { ...defaultSqlite(draft.id, draft.name), environment: draft.environment },
    );
    setTestResult(null);
    setTestError(null);
    setError(null);
  };

  const setEnvironment = (environment: ConnectionEnvironment) => {
    setDraft((current) => ({ ...current, environment }));
  };

  const setReadOnlyGuardrail = (readOnly: boolean) => {
    setDraft((current) =>
      current.driver === "sqlite"
        ? {
            ...current,
            readOnly,
            createIfMissing: readOnly ? false : current.createIfMissing,
          }
        : { ...current, readOnly },
    );
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    setError(null);
    try {
      const result = await testConnection(draft, password.length > 0 ? password : null);
      setTestResult(result);
    } catch (caught) {
      setTestError(normalizeAppError(caught));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const saved = await saveConnection(draft, password.length > 0 ? password : null);
      useConnectionsStore.getState().setActive(saved.id);
      closeDialog();
    } catch (caught) {
      setError(normalizeAppError(caught));
    } finally {
      setSaving(false);
    }
  };

  const busy = saving || testing;

  return (
    <Modal
      title={title}
      widthClass="w-[460px]"
      onClose={() => {
        if (!saving) closeDialog();
      }}
      footer={
        <>
          <button
            type="button"
            className="btn mr-auto"
            onClick={() => void handleTest()}
            disabled={busy}
          >
            {testing ? <Spinner /> : <Icon name="plug" />}
            Test Connection
          </button>
          <button
            type="button"
            className="btn"
            onClick={closeDialog}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="connection-form"
            className="btn btn-primary"
            disabled={busy}
          >
            {saving ? <Spinner className="border-white/40 border-t-white" /> : null}
            {mode === "create" ? "Save Connection" : "Save Changes"}
          </button>
        </>
      }
    >
      <form id="connection-form" onSubmit={(event) => void handleSave(event)} className="space-y-2.5">
        <div className="flex justify-center">
          <div className="inline-flex rounded-[6px] border border-border bg-panel2 p-0.5">
            {(["postgres", "sqlite"] as const).map((driver) => (
              <button
                key={driver}
                type="button"
                className={`h-[22px] rounded-[4px] px-3 text-[11px] ${
                  draft.driver === driver
                    ? "bg-accent text-accent-fg font-medium"
                    : "text-muted hover:bg-[var(--hover)] hover:text-fg"
                }`}
                onClick={() => setDriver(driver)}
                disabled={busy}
              >
                {driver === "postgres" ? "PostgreSQL" : "SQLite"}
              </button>
            ))}
          </div>
        </div>

        <Field label="Name">
          <input
            className="input"
            value={draft.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            placeholder="Local database"
            autoFocus
            spellCheck={false}
          />
        </Field>

        <Field label="Environment">
          <select
            className="input"
            value={draft.environment}
            onChange={(event) =>
              setEnvironment(event.target.value as ConnectionEnvironment)
            }
            disabled={busy}
          >
            <option value="none">None</option>
            <option value="local">Local</option>
            <option value="staging">Staging</option>
            <option value="production">Production</option>
          </select>
        </Field>

        {draft.driver === "postgres" ? (
          <>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Host">
                <input
                  className="input"
                  value={draft.host}
                  onChange={(event) => setDraft({ ...draft, host: event.target.value })}
                  spellCheck={false}
                />
              </Field>
              <Field label="Port">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={65535}
                  value={draft.port}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      port: Number.isFinite(event.target.valueAsNumber)
                        ? Math.trunc(event.target.valueAsNumber)
                        : 0,
                    })
                  }
                />
              </Field>
            </div>
            <Field label="Database">
              <input
                className="input"
                value={draft.database}
                onChange={(event) => setDraft({ ...draft, database: event.target.value })}
                spellCheck={false}
              />
            </Field>
            <Field label="Username">
              <input
                className="input"
                value={draft.username}
                onChange={(event) => setDraft({ ...draft, username: event.target.value })}
                spellCheck={false}
                autoCapitalize="off"
              />
            </Field>
            <Field
              label="Password"
              hint={
                mode === "edit"
                  ? "Leave blank to keep the password saved in Keychain."
                  : "Stored in macOS Keychain on save. Never kept in the UI."
              }
            >
              <input
                className="input"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={mode === "edit" ? "•••••••• (unchanged)" : "Optional"}
                autoComplete="new-password"
              />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="SSL Mode">
                <select
                  className="input"
                  value={draft.sslMode}
                  onChange={(event) =>
                    setDraft({ ...draft, sslMode: event.target.value as SslMode })
                  }
                >
                  {SSL_MODES.map((modeOption) => (
                    <option key={modeOption.value} value={modeOption.value}>
                      {modeOption.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Timeout ms">
                <input
                  className="input"
                  type="number"
                  min={0}
                  value={draft.connectTimeoutMs}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      connectTimeoutMs: Number.isFinite(event.target.valueAsNumber)
                        ? Math.max(0, Math.trunc(event.target.valueAsNumber))
                        : 0,
                    })
                  }
                />
              </Field>
            </div>
            <Field label="Root Cert">
              <input
                className="input"
                value={draft.sslRootCertPath ?? ""}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    sslRootCertPath: event.target.value === "" ? null : event.target.value,
                  })
                }
                placeholder="PEM file path (optional, verify modes)"
                spellCheck={false}
              />
            </Field>
          </>
        ) : (
          <>
            <Field label="Database File">
              <div className="flex gap-1.5">
                <input
                  className="input min-w-0 flex-1"
                  value={draft.path}
                  onChange={(event) => setDraft({ ...draft, path: event.target.value })}
                  placeholder="/absolute/path/to/database.sqlite"
                  spellCheck={false}
                />
              </div>
            </Field>
            <div className="grid grid-cols-[96px_minmax(0,1fr)] items-start gap-2">
              <span />
              <label className="flex items-center gap-2 text-[12px]">
                <input
                  type="checkbox"
                  checked={draft.createIfMissing}
                  onChange={(event) =>
                    setDraft({ ...draft, createIfMissing: event.target.checked })
                  }
                  disabled={draft.readOnly}
                />
                Create file if missing
              </label>
            </div>
          </>
        )}

        <div className="grid grid-cols-[96px_minmax(0,1fr)] items-start gap-2">
          <span />
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-[12px]">
              <input
                type="checkbox"
                checked={draft.readOnly}
                onChange={(event) => setReadOnlyGuardrail(event.target.checked)}
                disabled={busy}
              />
              Read-only guardrail
            </label>
            <p className="text-[10px] leading-snug text-faint">
              {draft.driver === "postgres"
                ? "Disables inline edits, requires confirmation for mutating SQL, and sets the PostgreSQL session read-only."
                : "Opens the SQLite file read-only; inline edits are disabled and writes are rejected."}
            </p>
          </div>
        </div>

        {error ? (
          <div className="rounded-[6px] border border-danger/40 bg-danger/10 px-2.5 py-2 text-[11px] text-danger">
            <div className="font-medium">{error.message}</div>
            {error.sqlState || error.nativeCode !== null ? (
              <div className="mt-0.5 text-[10px] tabular-nums opacity-80">
                {error.sqlState ? `SQLSTATE ${error.sqlState}` : ""}
                {error.sqlState && error.nativeCode !== null ? " · " : ""}
                {error.nativeCode !== null ? `code ${error.nativeCode}` : ""}
              </div>
            ) : null}
          </div>
        ) : null}

        {testResult ? (
          <div className="flex items-center gap-2 rounded-[6px] border border-success/40 bg-success/10 px-2.5 py-2 text-[11px] text-success">
            <Icon name="check" />
            <span>
              Connected — {testResult.serverVersion} ({testResult.latencyMs} ms)
            </span>
          </div>
        ) : null}

        {testError ? (
          <div className="rounded-[6px] border border-danger/40 bg-danger/10 px-2.5 py-2 text-[11px] text-danger">
            <div className="font-medium">{testError.message}</div>
            {testError.detail ? <div className="mt-0.5 opacity-85">{testError.detail}</div> : null}
            {testError.hint ? (
              <div className="mt-0.5 opacity-85">Hint: {testError.hint}</div>
            ) : null}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}

export function ConnectionDialogHost() {
  const dialog = useConnectionsStore((state) => state.dialog);
  if (!dialog) return null;
  return (
    <ConnectionDialogForm
      key={`${dialog.mode}-${dialog.config.id || "new"}-${dialog.config.driver}`}
      mode={dialog.mode}
      initialConfig={dialog.config}
    />
  );
}

import { useEffect, useId, useRef, useState } from "react";
import type { QueryParam } from "../../bindings";
import type {
  DetectedParameter,
  ParameterInput,
  ParameterInputType,
} from "../../utils/params";
import {
  PARAMETER_INPUT_TYPE_OPTIONS,
  buildQueryParams,
  defaultParameterInput,
  parameterInputToCellValue,
} from "../../utils/params";
import { Modal } from "../common/Modal";

function initialDraft(
  placeholders: ReadonlyArray<DetectedParameter>,
  savedValues: Record<string, ParameterInput>,
): Record<string, ParameterInput> {
  const draft: Record<string, ParameterInput> = {};
  for (const placeholder of placeholders) {
    const saved = savedValues[placeholder.token];
    draft[placeholder.token] = saved
      ? { type: saved.type, value: saved.value }
      : defaultParameterInput();
  }
  return draft;
}

export function ParameterPromptModal({
  sql,
  placeholders,
  savedValues,
  onCancel,
  onRun,
}: {
  sql: string;
  placeholders: ReadonlyArray<DetectedParameter>;
  savedValues: Record<string, ParameterInput>;
  onCancel: () => void;
  onRun: (values: Record<string, ParameterInput>, params: QueryParam[]) => void;
}) {
  const [draft, setDraft] = useState<Record<string, ParameterInput>>(() =>
    initialDraft(placeholders, savedValues),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const formId = useId();
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const firstSelectRef = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    const input = firstInputRef.current;
    if (input && !input.disabled) {
      input.focus();
      input.select();
      return;
    }
    firstSelectRef.current?.focus();
  }, []);

  const updateInput = (token: string, update: ParameterInput) => {
    setDraft((current) => ({ ...current, [token]: update }));
    setErrors((current) => {
      if (!(token in current)) return current;
      const next = { ...current };
      delete next[token];
      return next;
    });
  };

  const changeType = (token: string, type: ParameterInputType) => {
    setDraft((current) => {
      const input = current[token] ?? defaultParameterInput();
      let value = input.value;
      if (type === "null") {
        value = "";
      } else if (type === "boolean") {
        value = value === "false" ? "false" : "true";
      } else if (input.type === "null" || input.type === "boolean") {
        value = "";
      }
      return { ...current, [token]: { type, value } };
    });
    setErrors((current) => {
      if (!(token in current)) return current;
      const next = { ...current };
      delete next[token];
      return next;
    });
  };

  const handleSubmit = () => {
    const nextErrors: Record<string, string> = {};
    for (const placeholder of placeholders) {
      const input = draft[placeholder.token] ?? defaultParameterInput();
      const converted = parameterInputToCellValue(input);
      if (!converted.ok) {
        nextErrors[placeholder.token] = converted.error;
      }
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }
    const built = buildQueryParams(placeholders, draft);
    if (!built.ok) {
      setErrors({ [built.token]: built.error });
      return;
    }
    onRun(draft, built.params);
  };

  return (
    <Modal
      title="Query parameters"
      widthClass="w-[560px]"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="submit"
            form={formId}
            className="btn btn-primary"
          >
            Run
          </button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !(event.target instanceof HTMLButtonElement) &&
            !(event.target instanceof HTMLTextAreaElement)
          ) {
            event.preventDefault();
            handleSubmit();
          }
        }}
      >
        <p className="mb-3 text-[11px] text-muted">
          Enter values for this statement&rsquo;s parameters. Press{" "}
          <span className="font-mono text-fg/80">Enter</span> to run or{" "}
          <span className="font-mono text-fg/80">Esc</span> to cancel.
        </p>
        <div className="space-y-2">
          {placeholders.map((placeholder, index) => {
            const input = draft[placeholder.token] ?? defaultParameterInput();
            const error = errors[placeholder.token];
            const isNull = input.type === "null";
            const isBoolean = input.type === "boolean";
            return (
              <div
                key={placeholder.token}
                className="grid grid-cols-[minmax(76px,auto)_132px_minmax(0,1fr)] items-center gap-2"
              >
                <span
                  className="truncate font-mono text-[11px] text-fg"
                  title={placeholder.token}
                >
                  {placeholder.token}
                </span>
                <select
                  ref={index === 0 ? firstSelectRef : undefined}
                  aria-label={`Type for ${placeholder.token}`}
                  className="input h-[24px]"
                  value={input.type}
                  onChange={(event) =>
                    changeType(
                      placeholder.token,
                      event.target.value as ParameterInputType,
                    )
                  }
                >
                  {PARAMETER_INPUT_TYPE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                {isBoolean ? (
                  <select
                    ref={index === 0 ? firstSelectRef : undefined}
                    aria-label={`Boolean value for ${placeholder.token}`}
                    className="input h-[24px]"
                    value={input.value === "false" ? "false" : "true"}
                    onChange={(event) =>
                      updateInput(placeholder.token, {
                        type: "boolean",
                        value: event.target.value,
                      })
                    }
                  >
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : (
                  <input
                    ref={index === 0 ? firstInputRef : undefined}
                    aria-label={`Value for ${placeholder.token}`}
                    className="input h-[24px] font-mono"
                    value={isNull ? "" : input.value}
                    disabled={isNull}
                    placeholder={
                      isNull
                        ? "NULL"
                        : input.type === "integer"
                          ? "e.g. 42"
                          : input.type === "decimal"
                            ? "e.g. 3.14"
                            : input.type === "json"
                              ? '{"key": "value"}'
                              : "Value"
                    }
                    onChange={(event) =>
                      updateInput(placeholder.token, {
                        type: input.type,
                        value: event.target.value,
                      })
                    }
                  />
                )}
                {error ? (
                  <div className="col-start-2 col-span-2 text-[10px] text-danger">
                    {error}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        {sql.trim() ? (
          <pre className="mt-3 max-h-[120px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-border bg-input px-2.5 py-2 font-mono text-[10.5px] leading-relaxed text-muted">
            {sql}
          </pre>
        ) : null}
      </form>
    </Modal>
  );
}

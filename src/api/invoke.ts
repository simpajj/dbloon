import { invoke } from "@tauri-apps/api/core";
import type { AppError, ErrorCode } from "../bindings";

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  "invalidRequest",
  "connectionExists",
  "connectionBusy",
  "connectionNotFound",
  "connectionFailed",
  "schemaFailed",
  "queryFailed",
  "unsupported",
  "credentialFailed",
  "storageFailed",
  "internal",
]);

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODES.has(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function createAppError(
  code: ErrorCode,
  message: string,
  extra: Partial<Omit<AppError, "code" | "message">> = {},
): AppError {
  return {
    code,
    message,
    sqlState: extra.sqlState ?? null,
    nativeCode: extra.nativeCode ?? null,
    detail: extra.detail ?? null,
    hint: extra.hint ?? null,
    position: extra.position ?? null,
  };
}

export function isAppError(value: unknown): value is AppError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return isErrorCode(candidate.code) && typeof candidate.message === "string";
}

/**
 * Normalizes any thrown value (structured AppError from Rust, JS Error,
 * string, or unknown object) into the canonical AppError shape.
 */
export function normalizeAppError(value: unknown): AppError {
  if (isAppError(value)) {
    return {
      code: value.code,
      message: value.message,
      sqlState: optionalString(value.sqlState),
      nativeCode: optionalNumber(value.nativeCode),
      detail: optionalString(value.detail),
      hint: optionalString(value.hint),
      position: optionalNumber(value.position),
    };
  }
  if (typeof value === "object" && value !== null) {
    const candidate = value as Record<string, unknown>;
    const code = isErrorCode(candidate.code) ? candidate.code : "internal";
    const message =
      typeof candidate.message === "string"
        ? candidate.message
        : value instanceof Error
          ? value.message
          : String(value);
    return {
      code,
      message,
      sqlState: optionalString(candidate.sqlState),
      nativeCode: optionalNumber(candidate.nativeCode),
      detail: optionalString(candidate.detail),
      hint: optionalString(candidate.hint),
      position: optionalNumber(candidate.position),
    };
  }
  return createAppError("internal", typeof value === "string" ? value : String(value));
}

/** Typed Tauri invoke wrapper that converts rejections into AppError. */
export async function invokeCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw normalizeAppError(error);
  }
}

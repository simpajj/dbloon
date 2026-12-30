import type { ConnectionConfig, ConnectionInfo } from "../bindings";
import { isReadOnlySql } from "./sql";

export function isConnectionReadOnly(
  config: Pick<ConnectionConfig, "readOnly"> | null | undefined,
  session?: Pick<ConnectionInfo, "readOnly"> | null,
): boolean {
  return !!config?.readOnly || !!session?.readOnly;
}

/**
 * A read-only connection requires explicit confirmation before running any
 * statement that is not clearly read-only (as classified by `isReadOnlySql`).
 */
export function requiresReadOnlyConfirmation(
  readOnly: boolean,
  sql: string,
): boolean {
  return readOnly && !isReadOnlySql(sql);
}

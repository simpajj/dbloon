import type { ConnectionConfig, ConnectionEnvironment } from "../bindings";

export type EnvironmentPresentation = {
  label: string;
  shortLabel: string | null;
  /** Tailwind class for a small status dot; empty for untagged connections. */
  dotClass: string;
  /** Tailwind classes for a compact environment pill. */
  pillClass: string;
  /** Subtle tinted top border for an active tab. */
  tabTopBorderClass: string;
  /** Subtle tinted top border for the editor toolbar. */
  toolbarTopBorderClass: string;
};

const NONE: EnvironmentPresentation = {
  label: "None",
  shortLabel: null,
  dotClass: "",
  pillClass: "",
  tabTopBorderClass: "",
  toolbarTopBorderClass: "",
};

export const ENVIRONMENT_PRESENTATION: Record<
  ConnectionEnvironment,
  EnvironmentPresentation
> = {
  none: NONE,
  local: {
    label: "Local",
    shortLabel: "LOCAL",
    dotClass: "bg-success",
    pillClass: "border-success/35 bg-success/10 text-success",
    tabTopBorderClass: "shadow-[inset_0_2px_0_var(--success)]",
    toolbarTopBorderClass: "shadow-[inset_0_2px_0_var(--success)]",
  },
  staging: {
    label: "Staging",
    shortLabel: "STAGING",
    dotClass: "bg-warn",
    pillClass: "border-warn/40 bg-warn/10 text-warn",
    tabTopBorderClass: "shadow-[inset_0_2px_0_var(--warn)]",
    toolbarTopBorderClass: "shadow-[inset_0_2px_0_var(--warn)]",
  },
  production: {
    label: "Production",
    shortLabel: "PROD",
    dotClass: "bg-danger",
    pillClass: "border-danger/40 bg-danger/10 text-danger",
    tabTopBorderClass: "shadow-[inset_0_2px_0_var(--danger)]",
    toolbarTopBorderClass: "shadow-[inset_0_2px_0_var(--danger)]",
  },
};

export function connectionEnvironment(
  config: Pick<ConnectionConfig, "environment"> | null | undefined,
): ConnectionEnvironment {
  return config?.environment ?? "none";
}

export function environmentPresentation(
  environment: ConnectionEnvironment,
): EnvironmentPresentation {
  return ENVIRONMENT_PRESENTATION[environment] ?? NONE;
}

/** Production and staging get prominent warning indicators. */
export function isAlertEnvironment(environment: ConnectionEnvironment): boolean {
  return environment === "production" || environment === "staging";
}

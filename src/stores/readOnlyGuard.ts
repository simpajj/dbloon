import { create } from "zustand";
import type { ConnectionEnvironment } from "../bindings";

export type ReadOnlyConfirmationDetails = {
  sql: string;
  connectionName: string;
  environment: ConnectionEnvironment;
};

type PendingReadOnlyConfirmation = ReadOnlyConfirmationDetails & {
  resolve: (confirmed: boolean) => void;
};

type ReadOnlyGuardState = {
  pending: PendingReadOnlyConfirmation | null;
  requestConfirmation: (details: ReadOnlyConfirmationDetails) => Promise<boolean>;
  resolveConfirmation: (confirmed: boolean) => void;
};

export const useReadOnlyGuardStore = create<ReadOnlyGuardState>((set, get) => ({
  pending: null,
  requestConfirmation: (details) =>
    new Promise<boolean>((resolve) => {
      const existing = get().pending;
      if (existing) existing.resolve(false);
      set({ pending: { ...details, resolve } });
    }),
  resolveConfirmation: (confirmed) => {
    const pending = get().pending;
    if (!pending) return;
    set({ pending: null });
    pending.resolve(confirmed);
  },
}));

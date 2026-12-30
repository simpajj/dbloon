import { create } from "zustand";
import type {
  AppError,
  ConnectionConfig,
  ConnectionId,
  ConnectionInfo,
  ConnectionTestResult,
} from "../bindings";
import * as api from "../api/connections";
import { normalizeAppError } from "../api/invoke";
import type { ConnectionDialogState } from "../types/ui";

function defaultPostgresConfig(): ConnectionConfig {
  return {
    driver: "postgres",
    id: "",
    name: "",
    host: "localhost",
    port: 5432,
    database: "",
    username: "",
    sslMode: "prefer",
    sslRootCertPath: null,
    connectTimeoutMs: 5000,
    environment: "none",
    readOnly: false,
    ssh: null,
  };
}

function sortConfigs(configs: ConnectionConfig[]): ConnectionConfig[] {
  return [...configs].sort((a, b) => {
    const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    return byName !== 0 ? byName : a.id.localeCompare(b.id);
  });
}

export type ConnectionsState = {
  configs: ConnectionConfig[];
  loaded: boolean;
  loading: boolean;
  loadError: AppError | null;
  activeConnectionId: ConnectionId | null;
  sessions: Record<ConnectionId, ConnectionInfo>;
  connecting: Record<ConnectionId, boolean>;
  disconnecting: Record<ConnectionId, boolean>;
  operationError: AppError | null;
  dialog: ConnectionDialogState;

  load: () => Promise<void>;
  setActive: (connectionId: ConnectionId | null) => void;
  openCreateDialog: () => void;
  openEditDialog: (config: ConnectionConfig) => void;
  closeDialog: () => void;
  save: (
    config: ConnectionConfig,
    password: string | null,
    sshSecret: string | null,
  ) => Promise<ConnectionConfig>;
  remove: (connectionId: ConnectionId) => Promise<void>;
  connect: (connectionId: ConnectionId) => Promise<ConnectionInfo>;
  disconnect: (connectionId: ConnectionId) => Promise<void>;
  test: (
    config: ConnectionConfig,
    passwordOverride: string | null,
    sshSecretOverride: string | null,
  ) => Promise<ConnectionTestResult>;
  clearOperationError: () => void;
};

export const useConnectionsStore = create<ConnectionsState>((set, get) => ({
  configs: [],
  loaded: false,
  loading: false,
  loadError: null,
  activeConnectionId: null,
  sessions: {},
  connecting: {},
  disconnecting: {},
  operationError: null,
  dialog: null,

  load: async () => {
    if (get().loading) return;
    set({ loading: true, loadError: null });
    try {
      const configs = sortConfigs(await api.listConnections());
      const current = get().activeConnectionId;
      const activeConnectionId =
        current && configs.some((config) => config.id === current)
          ? current
          : (configs[0]?.id ?? null);
      set({ configs, loaded: true, loading: false, activeConnectionId });
    } catch (error) {
      set({ loadError: normalizeAppError(error), loaded: true, loading: false });
    }
  },

  setActive: (connectionId) => {
    set({ activeConnectionId: connectionId });
  },

  openCreateDialog: () => {
    set({ dialog: { mode: "create", config: defaultPostgresConfig() } });
  },

  openEditDialog: (config) => {
    set({ dialog: { mode: "edit", config: { ...config } } });
  },

  closeDialog: () => {
    set({ dialog: null });
  },

  save: async (config, password, sshSecret) => {
    // Passwords and SSH secrets are passed straight through to the backend
    // (Keychain) and are never stored in frontend state.
    const saved = await api.saveConnection(config, password, sshSecret);
    set((state) => {
      const exists = state.configs.some((item) => item.id === saved.id);
      const configs = exists
        ? state.configs.map((item) => (item.id === saved.id ? saved : item))
        : [...state.configs, saved];
      const activeConnectionId =
        !exists && state.activeConnectionId === null ? saved.id : state.activeConnectionId;
      return {
        configs: sortConfigs(configs),
        activeConnectionId,
      };
    });
    return saved;
  },

  remove: async (connectionId) => {
    await api.deleteConnection(connectionId);
    set((state) => {
      const configs = state.configs.filter((config) => config.id !== connectionId);
      const sessions = { ...state.sessions };
      delete sessions[connectionId];
      const activeConnectionId =
        state.activeConnectionId === connectionId
          ? (configs[0]?.id ?? null)
          : state.activeConnectionId;
      return { configs, sessions, activeConnectionId };
    });
  },

  connect: async (connectionId) => {
    set((state) => ({
      connecting: { ...state.connecting, [connectionId]: true },
      operationError: null,
    }));
    try {
      const info = await api.connect(connectionId);
      set((state) => ({
        sessions: { ...state.sessions, [connectionId]: info },
        connecting: { ...state.connecting, [connectionId]: false },
        activeConnectionId: connectionId,
      }));
      return info;
    } catch (error) {
      const appError = normalizeAppError(error);
      set((state) => ({
        connecting: { ...state.connecting, [connectionId]: false },
        operationError: appError,
      }));
      throw appError;
    }
  },

  disconnect: async (connectionId) => {
    set((state) => ({
      disconnecting: { ...state.disconnecting, [connectionId]: true },
      operationError: null,
    }));
    try {
      await api.disconnect(connectionId);
      set((state) => {
        const sessions = { ...state.sessions };
        delete sessions[connectionId];
        return {
          sessions,
          disconnecting: { ...state.disconnecting, [connectionId]: false },
        };
      });
    } catch (error) {
      const appError = normalizeAppError(error);
      set((state) => ({
        disconnecting: { ...state.disconnecting, [connectionId]: false },
        operationError: appError,
      }));
      throw appError;
    }
  },

  test: (config, passwordOverride, sshSecretOverride) =>
    api.testConnection(config, passwordOverride, sshSecretOverride),

  clearOperationError: () => set({ operationError: null }),
}));

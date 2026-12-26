import { createConversationReasoningPreferences } from "./conversation-reasoning-preferences.js";
import { createSessionSidebarPreferences } from "./session-sidebar-preferences.js";

const storageKeys = {
  environmentId: "abot-web.environmentId",
  pinnedSessions: "abot-web.pinnedSessions",
  currentSessionByEnvironment: "abot-web.currentSessionByEnvironment",
  lastToolPermissionMode: "abot-web.lastToolPermissionMode",
  sessionModels: "abot-web.sessionModels",
  lastModelByEnvironment: "abot-web.lastModelByEnvironment",
};

function parseObject(storage, key) {
  try {
    const raw = storage.getItem(key);
    const value = raw ? JSON.parse(raw) : {};
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.assign(Object.create(null), value)
      : Object.create(null);
  } catch {
    return Object.create(null);
  }
}

export function createClientPreferences(storage) {
  return {
    subscribe: (listener) => storage.subscribe?.(listener),
    flush: () => storage.flush?.(),
    ...createSessionSidebarPreferences(storage),
    ...createConversationReasoningPreferences(storage),
    loadPinnedSessions() {
      try {
        const acknowledged = storage.snapshot?.();
        const raw = acknowledged
          ? acknowledged.preferences[storageKeys.pinnedSessions]
          : storage.getItem(storageKeys.pinnedSessions);
        const value = raw ? JSON.parse(raw) : [];
        return Array.isArray(value)
          ? value.map((id) => String(id || "")).filter(Boolean)
          : [];
      } catch {
        return [];
      }
    },

    savePinnedSessions(sessionIds) {
      return storage.setItem(storageKeys.pinnedSessions, JSON.stringify(sessionIds));
    },

    loadLastToolPermissionMode(normalizeToolPermissionMode) {
      try {
        const mode = storage.getItem(storageKeys.lastToolPermissionMode);
        if (!["ask", "full_access", "full_plus"].includes(mode)) return "ask";
        return normalizeToolPermissionMode(mode);
      } catch {
        return "ask";
      }
    },

    saveLastToolPermissionMode(mode) {
      return storage.setItem(storageKeys.lastToolPermissionMode, mode);
    },

    loadModelPreferences() {
      return {
        sessionModels: parseObject(storage, storageKeys.sessionModels),
        lastModelByEnvironment: parseObject(
          storage,
          storageKeys.lastModelByEnvironment,
        ),
      };
    },

    saveModelPreferences(sessionModels, lastModelByEnvironment) {
      const sessions = storage.setItem(storageKeys.sessionModels, JSON.stringify(sessionModels));
      const environments = storage.setItem(
        storageKeys.lastModelByEnvironment,
        JSON.stringify(lastModelByEnvironment),
      );
      const saved = Promise.all([sessions, environments]);
      void saved.catch(() => {});
      return saved;
    },

    environmentId() {
      return String(storage.getItem(storageKeys.environmentId) || "").trim();
    },

    saveEnvironmentId(environmentId) {
      if (environmentId)
        return storage.setItem(storageKeys.environmentId, environmentId);
      return storage.removeItem(storageKeys.environmentId);
    },

    sessionIdForEnvironment(environmentId) {
      return String(
        parseObject(storage, storageKeys.currentSessionByEnvironment)[
          environmentId
        ] || "",
      );
    },

    saveSessionIdForEnvironment(environmentId, sessionId) {
      const sessions = parseObject(
        storage,
        storageKeys.currentSessionByEnvironment,
      );
      if (sessionId) sessions[environmentId] = sessionId;
      else delete sessions[environmentId];
      return storage.setItem(
        storageKeys.currentSessionByEnvironment,
        JSON.stringify(sessions),
      );
    },
  };
}

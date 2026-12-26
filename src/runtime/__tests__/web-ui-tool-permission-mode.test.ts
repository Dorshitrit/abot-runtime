import { describe, expect, test, vi } from "vitest";
import { createToolPermissionModeController } from "../../web-ui/app/controllers/tool-permission-mode-controller.js";
import { normalizeToolPermissionMode } from "../../web-ui/app/lib/tool-permission-mode.js";
import { createClientPreferences } from "../../web-ui/app/services/client-preferences.js";
import { createSessionComposerQueue } from "../../web-ui/app/lib/session-composer-queue.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

function control() {
  return {
    innerHTML: "", title: "", disabled: false, hidden: false,
    classList: { toggle: vi.fn() }, setAttribute: vi.fn(), focus: vi.fn(),
    querySelectorAll: () => [],
  };
}

function modeHarness(supported = true, storage = memoryStorage()) {
  let sessionId = "one";
  const preferences = createClientPreferences(storage);
  const state: Parameters<typeof createToolPermissionModeController>[0]["state"] = {
    config: { backend: "runtime", supportedToolPermissionModes:
      supported ? ["ask", "full_access", "full_plus"] : ["ask", "full_access"] },
    sessionModes: {}, permissionModeMenuOpen: false,
  };
  const recordControlEvent = vi.fn();
  let environment = "dev";
  const save = vi.fn(async (sessionId: string, toolPermissionMode: string, _environmentId: string) => ({ sessionId, toolPermissionMode }));
  const get = vi.fn(async (sessionId: string, _environmentId: string) => ({ sessionId, toolPermissionMode: "ask" }));
  const controller = createToolPermissionModeController({
    client: { setSessionPermission: save, getSessionPermission: get },
    selectedEnvironmentId: () => environment,
    state, preferences, recordControlEvent,
    dom: { permissionModeButton: control(), permissionModeMenu: control() },
    getComposerSessionId: () => sessionId,
  });
  return {
    state, preferences, controller, recordControlEvent, save, get,
    selectEnvironment: (name: string) => { environment = name; },
    selectSession: (id: string) => { sessionId = id; },
  };
}

describe("explicit FULL+ client selection", () => {
  test.each([undefined, null, "", "full_access", "Full", "FULL+", "FULL_PLUS", "future_mode"])(
    "keeps legacy FULL as the default for %s without upgrading it", (value) => {
      expect(normalizeToolPermissionMode(value)).toBe("full_access");
    },
  );

  test("preserves ASK aliases and accepts only the explicit FULL+ wire value", () => {
    expect(normalizeToolPermissionMode("ask")).toBe("ask");
    expect(normalizeToolPermissionMode("approval_required")).toBe("ask");
    expect(normalizeToolPermissionMode("full_plus")).toBe("full_plus");
  });

  test("ignores all legacy session preferences, including full trust, and only uses a validated snapshot", () => {
    const storage = memoryStorage();
    storage.setItem("abot-web.sessionModes", JSON.stringify({ one: { toolPermissionMode: "full_plus", savedAt: 10 } }));
    storage.setItem("abot-web.lastToolPermissionMode", "full_plus");
    const { controller } = modeHarness(true, storage);
    const scope = { environmentId: "dev", sessionId: "one" };
    expect(controller.currentToolPermissionMode()).toBe("ask");
    for (const mode of ["full_plus", "full_access", "ask", undefined, "FULL+", "future_mode", {}]) {
      controller.applySessionPermission({ toolPermissionMode: mode }, scope);
      expect(controller.currentToolPermissionMode()).toBe(["full_access", "full_plus"].includes(String(mode)) ? mode : "ask");
    }
  });

  test("saves immediately without a message, scoped to the current environment and session", async () => {
    const { controller, save, selectEnvironment } = modeHarness();
    await controller.setToolPermissionMode("full_plus");
    expect(save).toHaveBeenCalledWith("one", "full_plus", "dev");
    expect(controller.permissionSettings()).toEqual({ toolPermissionMode: "full_plus" });
    selectEnvironment("prod");
    expect(controller.currentToolPermissionMode()).toBe("ask");
    await controller.setToolPermissionMode("full_access");
    selectEnvironment("dev");
    expect(controller.currentToolPermissionMode()).toBe("full_plus");
    controller.clearSessionMode("one");
    expect(controller.currentToolPermissionMode()).toBe("ask");
  });

  test("a draft initializes its session only once and never saves an empty chat", async () => {
    const { controller, save } = modeHarness();
    controller.initializeSessionMode("one");
    await controller.setToolPermissionMode("full_plus");
    const settings = controller.permissionSettings();
    expect(settings).toEqual({ toolPermissionMode: "full_plus", initializeSessionPermission: true });
    expect(save).not.toHaveBeenCalled();
    controller.submittedSessionPermission({ action: "send", settings, payload: { scope: { environmentId: "dev", sessionId: "one" } } });
    expect(controller.permissionSettings()).toEqual({ toolPermissionMode: "full_plus" });
    await controller.setToolPermissionMode("ask");
    expect(save).toHaveBeenCalledWith("one", "ask", "dev");
  });

  test("selecting Ask during the first send persists it for later turns without changing the captured mode", async () => {
    const { controller, save } = modeHarness();
    controller.initializeSessionMode("one");
    await controller.setToolPermissionMode("full_plus");
    const settings = controller.permissionSettings();
    await controller.setToolPermissionMode("ask");
    controller.submittedSessionPermission({ action: "send", settings, payload: { scope: { environmentId: "dev", sessionId: "one" } } });
    expect(save).toHaveBeenCalledWith("one", "ask", "dev");
    expect(settings.toolPermissionMode).toBe("full_plus");
    expect(controller.currentToolPermissionMode()).toBe("ask");
  });

  test("an update in another window is applied without a model event and delayed reads cannot overwrite a later choice", async () => {
    const { controller, get } = modeHarness();
    const event = { type: "workspace_changed", resources: ["session-permissions"], environment: "dev" };
    await controller.refreshSessionPermission({ ...event, environment: "prod" });
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ sessionId: "one", toolPermissionMode: "full_access" });
    await controller.refreshSessionPermission(event);
    expect(controller.currentToolPermissionMode()).toBe("full_access");
    const reading = controller.refreshSessionPermission(event);
    await controller.setToolPermissionMode("full_plus");
    await reading;
    expect(controller.currentToolPermissionMode()).toBe("full_plus");
  });

  test("reports an unsuccessful update and reconciles with the server", async () => {
    const { controller, save, recordControlEvent, get, preferences } = modeHarness();
    save.mockRejectedValueOnce(new Error("not saved"));
    await controller.setToolPermissionMode("full_plus");
    expect(recordControlEvent).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith("one", "dev");
    expect(preferences.loadLastToolPermissionMode(normalizeToolPermissionMode)).toBe("ask");
    expect(controller.currentToolPermissionMode()).toBe("ask");
    expect(controller.currentToolPermissionMode()).toBe("ask");
  });

  test.each(["ask", "full_access", "full_plus"] as const)(
    "new sessions inherit explicit %s across browser reloads, while old sessions keep their modes", async (mode) => {
      const storage = memoryStorage();
      const first = modeHarness(true, storage);
      await first.controller.setToolPermissionMode(mode);
      const restored = modeHarness(true, storage);
      expect(restored.controller.currentToolPermissionMode()).toBe("ask");
      restored.controller.applySessionPermission({ toolPermissionMode: mode }, { sessionId: "one", environmentId: "dev" });
      expect(restored.controller.currentToolPermissionMode()).toBe(mode);
      for (const id of ["new-ordinary", "new-project", "new-home", "new-implicit"]) {
        restored.controller.initializeSessionMode(id);
        restored.selectSession(id);
        expect(restored.controller.currentToolPermissionMode()).toBe(mode);
      }
      restored.selectSession("old-session-without-entry");
      expect(restored.controller.currentToolPermissionMode()).toBe("ask");
      expect(restored.preferences.loadLastToolPermissionMode(normalizeToolPermissionMode)).toBe(mode);
    },
  );

  test("opening or initializing an existing session preserves its mode and the last user choice", async () => {
    const harness = modeHarness();
    await harness.controller.setToolPermissionMode("ask");
    harness.selectSession("two");
    await harness.controller.setToolPermissionMode("full_access");
    harness.selectSession("three");
    await harness.controller.setToolPermissionMode("full_plus");
    for (const [id, expected] of [["one", "ask"], ["two", "full_access"], ["three", "full_plus"]]) {
      harness.selectSession(id);
      harness.controller.initializeSessionMode(id);
      expect(harness.controller.currentToolPermissionMode()).toBe(expected);
      expect(harness.preferences.loadLastToolPermissionMode(normalizeToolPermissionMode)).toBe("full_plus");
    }
    harness.controller.clearSessionMode("three");
    harness.controller.initializeSessionMode("new-after-delete");
    harness.selectSession("new-after-delete");
    expect(harness.controller.currentToolPermissionMode()).toBe("full_plus");
  });

  test.each([null, "FULL+", "FULL_PLUS", "future_mode", "{}"])(
    "does not infer FULL+ from a missing or invalid stored default %s", (stored) => {
      const storage = memoryStorage();
      if (stored !== null) storage.setItem("abot-web.lastToolPermissionMode", stored);
      const harness = modeHarness(true, storage);
      harness.controller.initializeSessionMode("new");
      harness.selectSession("new");
      expect(harness.controller.currentToolPermissionMode()).toBe("ask");
    },
  );

  test("captures a new session mode once instead of following later default changes", async () => {
    const harness = modeHarness();
    await harness.controller.setToolPermissionMode("ask");
    harness.controller.initializeSessionMode("new");
    harness.controller.setToolPermissionMode("full_plus");
    harness.selectSession("new");
    expect(harness.controller.currentToolPermissionMode()).toBe("ask");
  });

  test("does not grant an unavailable mode or silently erase a restored choice", () => {
    const harness = modeHarness(false);
    harness.controller.setToolPermissionMode("full_plus");
    expect(harness.state.sessionModes).toEqual({});
    expect(harness.preferences.loadLastToolPermissionMode(normalizeToolPermissionMode)).toBe("ask");
    expect(harness.recordControlEvent).toHaveBeenCalledOnce();
    harness.controller.applySessionPermission({ toolPermissionMode: "full_plus" }, { sessionId: "one", environmentId: "dev" });
    harness.controller.renderPermissionMode();
    expect(harness.controller.currentToolPermissionMode()).toBe("full_plus");
    expect(harness.state.sessionModes[JSON.stringify(["dev", "one"])]?.toolPermissionMode).toBe("full_plus");
    harness.controller.setToolPermissionMode("ask");
    expect(harness.controller.currentToolPermissionMode()).toBe("ask");
  });

  test("queued modes survive refresh and later changes to the session selection", () => {
    const storage = memoryStorage();
    const harness = modeHarness();
    const queue = createSessionComposerQueue({ storage });
    const scope = { environmentId: "prod", sessionId: "one" };
    const item = {
      waitForRequestId: "running", text: "queued task", attachments: [],
      agentMode: "reasoning", toolPermissionMode: harness.controller.currentToolPermissionMode(),
    };
    queue.enqueue(scope, item);
    harness.controller.setToolPermissionMode("full_plus");
    item.toolPermissionMode = "full_plus";
    const restored = createSessionComposerQueue({ storage });
    const first = restored.releaseForTerminal(scope, "running");
    expect(first?.item.toolPermissionMode).toBe("ask");
    restored.bindReleasedSuccess(scope, first!.releaseToken, "second");
    restored.enqueue(scope, { ...item, waitForRequestId: "second" });
    harness.controller.setToolPermissionMode("ask");
    expect(restored.releaseForTerminal(scope, "second")?.item.toolPermissionMode).toBe("full_plus");
  });
});

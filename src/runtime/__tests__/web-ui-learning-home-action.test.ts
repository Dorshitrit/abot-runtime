import { afterEach, describe, expect, test, vi } from "vitest";
import { readHostReadiness } from "../../web-ui/system-host-setup/readiness.js";
// @ts-expect-error Browser-only component has no declaration surface.
import { createPassiveLearningHome } from "../../web-ui/app/components/passive-learning/home.js";
// @ts-expect-error Browser-only feature has no declaration surface.
import { createPassiveLearningFeature } from "../../web-ui/app/passive-learning-feature.js";
import { FakeElement } from "./support/fake-element.js";

function stoppedStatus() {
  return {
    preferences: {
      enabled: false, processingPaused: true, modelProfileId: "saved-model",
      activityPermissions: { collection: true, learning: false, proactive: false },
      excludedApplications: ["private-app"], analysisIntervalMinutes: 15,
      analysisWindow: { start: "09:00", end: "17:00", timeZone: "UTC" },
      maxConcurrentBatches: 2,
    },
    state: "off", reason: "", pendingObservations: 0,
    processing: false, activeBatches: 0, recentMemories: [],
  };
}

function readySnapshot() {
  return {
    status: stoppedStatus() as ReturnType<typeof stoppedStatus> | null,
    hostConnection: { connected: true, readiness: { ready: true } } as Record<string, unknown> | null,
    saving: false, loadingStatus: false, statusError: "",
  };
}

function createRoot() {
  const document = {} as ConstructorParameters<typeof FakeElement>[1];
  document.createElement = (tag) => new FakeElement(tag, document);
  document.documentElement = document.createElement("html");
  document.body = document.createElement("body");
  return document.createElement("section");
}

function homeHarness(snapshot = readySnapshot()) {
  const root = createRoot();
  const openLearning = vi.fn();
  const configure = vi.fn();
  const home = createPassiveLearningHome({
    openLearning, actions: { snapshot: () => snapshot, configure },
  });
  home.mount(root);
  home.render(snapshot);
  const button = root.querySelector("[data-learning-open]")!;
  return { root, home, snapshot, button, configure, openLearning };
}

afterEach(() => vi.unstubAllGlobals());

describe("Home Co-worker quick action", () => {
  test("the status disclosure can reveal and hide live controls without starting a saved configuration", () => {
    const h = homeHarness();
    const trigger = h.root.querySelector("[data-learning-details]")!;
    const summary = trigger.querySelector("[data-learning-summary]")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-controls")).toBe(h.root.querySelector(".home-learning-agent")!.getAttribute("id"));
    expect(summary.textContent).toBe("Paused");
    summary.dispatch("click");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    h.home.render({ ...h.snapshot, statusError: "Offline" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(summary.getAttribute("data-tone")).toBe("attention");
    expect(h.root.querySelector("[data-learning-status]")?.textContent).toBe("Offline");
    h.home.render(h.snapshot);
    expect(h.root.querySelector("[data-learning-open]")).toBe(h.button);
    trigger.dispatch("click");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(h.openLearning).not.toHaveBeenCalled();
    expect(h.configure).not.toHaveBeenCalled();
  });

  test("the Home popover closes on Escape, outside interaction and workspace changes without configuring Spark", () => {
    const h = homeHarness();
    const trigger = h.root.querySelector("[data-learning-details]")!;
    const events = new EventTarget();
    Object.assign(h.root.ownerDocument, { addEventListener: events.addEventListener.bind(events) });
    trigger.dispatch("click");
    const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    events.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(h.root.ownerDocument.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    for (const name of ["pointerdown", "focusin"]) {
      trigger.dispatch("click");
      events.dispatchEvent(new Event(name));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    }
    trigger.dispatch("click");
    h.home.render({ ...h.snapshot, homeActive: false });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(h.configure).not.toHaveBeenCalled();
    expect(h.openLearning).not.toHaveBeenCalled();
  });

  test("a consent review remains visible before the user expands the Spark controls", () => {
    const snapshot = readySnapshot();
    snapshot.status!.preferences.enabled = true;
    snapshot.status!.reason = "collection_consent_required";
    const h = homeHarness(snapshot);
    const summary = h.root.querySelector("[data-learning-summary]")!;
    expect(summary.textContent).toBe("Review collection access");
    expect(summary.getAttribute("data-tone")).toBe("attention");
    summary.dispatch("click");
    expect(h.configure).not.toHaveBeenCalled();
    expect(h.button.textContent).toBe("Review collection access");
  });

  test.each([0, 3])("opens idle processing with %i pending observations without enabling collection", (pending) => {
    const snapshot = readySnapshot();
    snapshot.status!.preferences.processingPaused = false;
    snapshot.status!.pendingObservations = pending;
    snapshot.hostConnection = null;
    const before = structuredClone(snapshot.status!.preferences);
    const h = homeHarness(snapshot);
    expect(h.button.textContent).toBe("Open ABot Spark");
    h.button.dispatch("click");
    expect(h.openLearning).toHaveBeenCalledOnce();
    expect(h.configure).not.toHaveBeenCalled();
    expect(snapshot.status!.preferences).toEqual(before);
  });

  test("starts a ready saved configuration without changing processing or schedule preferences", () => {
    const h = homeHarness();
    const preferences = structuredClone(h.snapshot.status!.preferences);
    expect(h.root.hidden).toBe(false);
    expect(h.root.querySelector(".home-learning-summary")).toBeNull();
    expect(h.button.textContent).toBe("Start ABot Spark");
    h.button.dispatch("click");
    expect(h.configure).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(h.snapshot.status!.preferences).toEqual(preferences);
    expect(h.openLearning).not.toHaveBeenCalled();
  });

  test.each([true, false])("native Windows local access never starts unpaired collection (direct access=%s)", async (directAccessReady) => {
    const status = { paired: false, connected: false } as const;
    const resolveTarget = vi.fn(async () => ({ id: "windows", transport: "native", shell: "powershell.exe" } as const));
    if (!directAccessReady) resolveTarget.mockRejectedValueOnce(new Error("missing shell"));
    const readiness = await readHostReadiness(status, {
      facts: { platform: "win32", kernelRelease: "Windows_NT" }, resolveTarget,
    });
    const snapshot = readySnapshot();
    snapshot.hostConnection = { ...status, readiness };
    const h = homeHarness(snapshot);
    expect(readiness).toMatchObject({ ready: false, directAccessReady });
    expect(h.button.textContent).toBe("Set up ABot Spark");
    h.button.dispatch("click");
    expect(h.openLearning).toHaveBeenCalledOnce();
    expect(h.configure).not.toHaveBeenCalled();
  });

  test("a capable connected Companion still allows authorized collection on native Windows", async () => {
    const status = { paired: true, connected: true, connectionId: "native-windows-companion", capabilities: ["computer_control_v1", "passive-observations-v1", "host_secret_protection_v1", "system_command_output_v1"] } as const;
    const readiness = await readHostReadiness(status, {
      facts: { platform: "win32", kernelRelease: "Windows_NT" },
    });
    const snapshot = readySnapshot();
    snapshot.hostConnection = { ...status, readiness };
    const h = homeHarness(snapshot);
    expect(readiness).toMatchObject({ ready: true, route: "companion" });
    expect(h.button.textContent).toBe("Start ABot Spark");
    h.button.dispatch("click");
    expect(h.configure).toHaveBeenCalledExactlyOnceWith({ enabled: true });
    expect(h.openLearning).not.toHaveBeenCalled();
  });

  test.each([
    ["not connected", (s: ReturnType<typeof readySnapshot>) => { s.hostConnection = null; }],
    ["setup required despite connection", (s: ReturnType<typeof readySnapshot>) => {
      s.hostConnection = { connected: true, readiness: { ready: false } };
    }],
    ["no saved model", (s: ReturnType<typeof readySnapshot>) => { s.status!.preferences.modelProfileId = ""; }],
    ["status error", (s: ReturnType<typeof readySnapshot>) => { s.statusError = "Status unavailable"; }],
    ["processing failure", (s: ReturnType<typeof readySnapshot>) => {
      s.status!.state = "failed"; s.status!.reason = "learning_memory_unavailable";
    }],
  ])("opens setup without a mutation when %s", (_name, change) => {
    const snapshot = readySnapshot();
    change(snapshot);
    const h = homeHarness(snapshot);
    expect(h.button.textContent).toBe("Set up ABot Spark");
    h.button.dispatch("click");
    expect(h.openLearning).toHaveBeenCalledOnce();
    expect(h.configure).not.toHaveBeenCalled();
  });

  test("keeps the setup entry visible before any status or installation is available", () => {
    const snapshot = readySnapshot();
    snapshot.status = null;
    snapshot.hostConnection = null;
    const h = homeHarness(snapshot);
    expect(h.root.hidden).toBe(false);
    expect(h.root.querySelector(".home-learning-summary")).toBeNull();
    expect(h.button.textContent).toBe("Set up ABot Spark");
    h.button.dispatch("click");
    expect(h.openLearning).toHaveBeenCalledOnce();
    expect(h.configure).not.toHaveBeenCalled();
  });

  test("keeps saved knowledge out of Home while retaining the Co-worker entry", () => {
    const h = homeHarness();
    h.home.render({ ...h.snapshot, status: {
      ...h.snapshot.status,
      recentMemories: [{ id: "saved", content: "Saved context", createdAt: "2026-09-25T08:00:00Z" }],
    } });
    expect(h.root.querySelector("[data-learning-memories]")).toBeNull();
    expect(h.root.textContent).not.toContain("Saved context");
    expect(h.button.hidden).toBe(false);
  });

  test("opens an enabled Co-worker without resuming automatic collection or processing pauses", () => {
    const snapshot = readySnapshot();
    snapshot.status!.preferences.enabled = true;
    snapshot.status!.state = "paused";
    snapshot.status!.reason = "continuous_activity";
    const h = homeHarness(snapshot);
    expect(h.button.textContent).toBe("Open ABot Spark");
    h.button.dispatch("click");
    expect(h.openLearning).toHaveBeenCalledOnce();
    expect(h.configure).not.toHaveBeenCalled();
    expect(snapshot.status!.preferences.processingPaused).toBe(true);
  });

  test.each(["saving", "loadingStatus"] as const)("disables the action during %s", (field) => {
    const h = homeHarness();
    h.snapshot[field] = true;
    h.home.render(h.snapshot);
    expect(h.button.disabled).toBe(true);
    h.button.dispatch("click");
    expect(h.configure).not.toHaveBeenCalled();
    expect(h.openLearning).not.toHaveBeenCalled();
  });

  test("reads current saving state before a repeated click, even before a presentation refresh", () => {
    const h = homeHarness();
    h.snapshot.saving = true;
    h.button.dispatch("click");
    expect(h.configure).not.toHaveBeenCalled();
  });

  test("uses the feature's existing controller to serialize starts and display a rejected mutation", async () => {
    vi.stubGlobal("document", { visibilityState: "visible" });
    const root = createRoot();
    const learningRoot = createRoot();
    const status = stoppedStatus();
    let rejectStart!: (error: Error) => void;
    const client = {
      loadPassiveLearning: vi.fn(async () => ({ ok: true, status })),
      getSystemHostConnection: vi.fn(async () => ({ collectionConsent: { accepted: true }, readiness: { ready: true } })),
      configurePassiveLearning: vi.fn(() => new Promise((_resolve, reject) => { rejectStart = reject; })),
    };
    const openLearning = vi.fn();
    const feature = createPassiveLearningFeature({
      client, getEnvironmentId: () => "dev", learningRoot,
      openLearning, showActivityMemories: vi.fn(), openComputerAccess: vi.fn(),
    });
    feature.mountHome(root);
    feature.setWorkspace("home");
    const button = root.querySelector("[data-learning-open]")!;
    await vi.waitFor(() => expect(button.textContent).toBe("Start ABot Spark"));
    button.dispatch("click");
    expect(button.disabled).toBe(true);
    button.dispatch("click");
    expect(client.configurePassiveLearning).toHaveBeenCalledExactlyOnceWith({ enabled: true }, "dev");
    rejectStart(new Error("Start rejected"));
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(root.querySelector("[data-learning-status]")?.textContent).toContain("Start rejected");
    expect(button.textContent).toBe("Set up ABot Spark");
    expect(learningRoot.querySelector('[data-learning-panel="insights"]')?.hidden).toBe(false);
    openLearning.mockReturnValueOnce(false);
    button.dispatch("click");
    expect(learningRoot.querySelector('[data-learning-panel="insights"]')?.hidden).toBe(false);
    button.dispatch("click");
    expect(openLearning).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(learningRoot.querySelector('[data-learning-panel="settings"]')?.hidden).toBe(false));
    expect(learningRoot.querySelector('[data-learning-panel="insights"]')?.hidden).toBe(true);
    expect(client.configurePassiveLearning).toHaveBeenCalledTimes(1);
    expect(feature.snapshot().status.preferences).toEqual(status.preferences);
  });
});

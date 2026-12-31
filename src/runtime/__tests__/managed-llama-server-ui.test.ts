import { afterEach, expect, test, vi } from "vitest";
import { createModelWizardHarness, type FakeElement } from "./support/model-setup-wizard-harness.js";
// @ts-expect-error Browser JavaScript has no declaration surface.
import { createManagedServerDialog } from "../../web-ui/app/components/managed-llama-server/dialog.js";
// @ts-expect-error Browser JavaScript has no declaration surface.
import { createEmbeddingSetupStep } from "../../web-ui/app/components/runtime-setup/embedding.js";
import { createRuntimeSetupGuide } from "../../web-ui/app/components/runtime-setup-guide.js";
import { managedEmbeddingHandoff } from "../../web-ui/managed-llama/server/embedding-handoff.js";

const settings = { startup: "manual", port: 8080, sleepIdleSeconds: 60, maxLoadedModels: 2,
  models: [{ alias: "chat", modelPath: "/synthetic/model.gguf", contextTokens: 4096, gpuLayers: 0 }],
  embedding: { alias: "embed", modelPath: "/synthetic/embedding.gguf", contextTokens: 4096, gpuLayers: 0, port: 8081, pooling: "mean", batchTokens: 512 } };
const server = (extra = {}) => ({ configured: true, supported: true, installation: "installed", busy: false,
  phase: "stopped", ownsProcess: false, legacyOwnsProcess: false, settings: structuredClone(settings), revision: "a".repeat(32), models: [], ...extra });
const client = () => ({ getManagedLlamaServer: vi.fn(async () => ({ server: server() })),
  managedLlamaServerAction: vi.fn(async (_action: string, _input: unknown, _env: string) => ({ server: server() })),
  getManagedLlamaStatus: vi.fn(async () => ({})), managedLlamaAction: vi.fn(async () => ({})) });
async function settle() { for (let n = 0; n < 50; n++) await Promise.resolve(); }
function deferred() { let resolve!: (value: any) => void; const promise = new Promise<any>(yes => { resolve = yes; }); return { promise, resolve }; }
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); vi.useRealTimers(); });
async function dialogFixture() {
  const h = createModelWizardHarness(); h.wizard.dispose();
  let environment = "dev";
  const api = client(), changed = vi.fn();
  const dialog = createManagedServerDialog({ client: api, getEnvironmentId: () => environment, documentRoot: h.document, onChange: changed });
  closers.push(dialog.close); await dialog.open();
  const element = h.document.body.querySelector(".llama-server-dialog")!;
  return { api, dialog, element, changed, environment: (value: string) => { environment = value; }, document: h.document };
}
const click = (element: FakeElement, action: string) => element.querySelector('[data-llama-action="' + action + '"]')!.dispatch("click");
const engineUpdate = {
  installedRelease: { tag: "b100" },
  release: { tag: "b200", name: "llama-b200.tar.gz", size: 1234 },
};
test("manual GGUF errors show only approved explanations and preserve the selected file for correction", async () => {
  const h = await dialogFixture();
  for (const [key, value] of Object.entries({ modelPath: "/synthetic/new.gguf", alias: "new" })) {
    const input = h.element.querySelector('[data-llama-field="candidate:' + key + '"]')!;
    input.value = value; input.dispatch("input");
  }
  for (const message of ["Split files are not supported. Choose a single GGUF file.", "private-error"]) {
    h.api.managedLlamaServerAction.mockRejectedValueOnce(Object.assign(new Error("private-detail"), {
      code: "unsupported_server_model", payload: { error: "unsupported_server_model", message },
    }));
    click(h.element, "inspect-model"); await settle();
    expect(h.element.textContent).toContain(message === "private-error" ? "Could not check the GGUF" : message);
    expect(h.element.textContent).not.toContain("private-");
    expect(h.element.querySelector('[data-llama-field="candidate:modelPath"]')!.value).toBe("/synthetic/new.gguf");
  }
  expect(h.api.managedLlamaServerAction.mock.calls.map(([action]) => action)).toEqual(["inspect-model", "inspect-model"]);
});
test("a missing engine keeps the initial install action without an update prompt", async () => {
  const h = await dialogFixture();
  h.api.getManagedLlamaServer.mockResolvedValueOnce({ server: server({ installation: "missing", release: engineUpdate.release }) });
  click(h.element, "refresh"); await settle();
  const install = h.element.querySelector('[data-llama-action="install"]')!;
  expect(install.textContent).toContain("Download and install");
  expect(install.disabled).toBe(false);
  click(h.element, "install"); await settle();
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledExactlyOnceWith("install", {}, "dev");
});
test("a stale update button cannot interrupt a server that started while editing", async () => {
  vi.useFakeTimers();
  const h = await dialogFixture();
  h.api.getManagedLlamaServer.mockResolvedValueOnce({ server: server(engineUpdate) });
  click(h.element, "refresh"); await settle();
  h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.focus();
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ ...engineUpdate, ownsProcess: true, phase: "ready" }) });
  await vi.advanceTimersByTimeAsync(5000);
  click(h.element, "install"); await settle();
  expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
});
test.each([{ ownsProcess: true, phase: "ready" }, { legacyOwnsProcess: true }, { busy: true }])(
  "engine update cannot interrupt an active operation %j",
  async status => {
    const h = await dialogFixture();
    h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ ...engineUpdate, ...status }) });
    click(h.element, "refresh"); await settle();
    const update = h.element.querySelector('[data-llama-action="install"]')!;
    expect(update.textContent).toContain("Update engine");
    expect(update.disabled).toBe(true);
    expect(h.element.innerHTML).toContain("b100 → b200");
    click(h.element, "install"); await settle();
    expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
    expect(h.api.managedLlamaAction).not.toHaveBeenCalled();
  },
);
test("updating a stopped engine preserves a draft and never saves or starts the server", async () => {
  const h = await dialogFixture();
  const update = () => h.element.querySelector('[data-llama-action="install"]');
  expect(update()).toBeNull();
  h.api.getManagedLlamaServer.mockResolvedValueOnce({ server: server(engineUpdate) });
  click(h.element, "refresh"); await settle();
  expect(update()!.disabled).toBe(false);
  expect(h.element.querySelector('[data-llama-action="start"]')!.disabled).toBe(false);
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!;
  sleep.value = "150"; sleep.dispatch("input");
  h.api.managedLlamaServerAction.mockRejectedValueOnce(Object.assign(new Error("fixture"), { code: "install_failed" }));
  click(h.element, "install"); await settle();
  expect(h.element.innerHTML).toContain("install_failed");
  expect(update()!.disabled).toBe(false);
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledExactlyOnceWith("install", {}, "dev");
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ server: server({ release: engineUpdate.release }) });
  click(h.element, "install"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls).toEqual([["install", {}, "dev"], ["install", {}, "dev"]]);
  expect(update()).toBeNull();
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.value).toBe("150");
  expect(h.element.querySelector('[data-llama-action="save"]')!.disabled).toBe(false);
});
test("slot changes apply only to the selected chat model and survive reopening", async () => {
  const h = await dialogFixture();
  const other = { ...settings.models[0]!, alias: "second", modelPath: "/synthetic/second.gguf", parallelSlots: 2 };
  const initial = { ...settings, models: [...settings.models, other] };
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ settings: initial }) });
  click(h.element, "refresh"); await settle();
  const slots = (index: number) => h.element.querySelector('[data-llama-field="model:' + index + ':parallelSlots"]')!;
  expect(slots(0).value).toBe("1");
  expect(slots(1).value).toBe("2");
  expect(h.element.querySelector('[data-llama-field="embedding:parallelSlots"]')).toBeNull();
  const input = slots(0);
  input.value = "4"; input.dispatch("input");
  expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
  const updated = { ...initial, models: [{ ...settings.models[0]!, parallelSlots: 4 }, other] };
  const saved = { server: server({ settings: updated }) };
  h.api.managedLlamaServerAction.mockResolvedValue(saved);
  click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledExactlyOnceWith("configure",
    { settings: updated, revision: "a".repeat(32) }, "dev");
  h.api.getManagedLlamaServer.mockResolvedValue(saved);
  h.dialog.close(); await h.dialog.open();
  expect(slots(0).value).toBe("4");
  expect(slots(1).value).toBe("2");
});
test("startup and sleep drafts require explicit save; closing and reopening never starts a server", async () => {
  const h = await dialogFixture();
  const mode = h.element.querySelector('[data-llama-field="startup"]')!; mode.value = "with-abot"; mode.dispatch("input");
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; sleep.value = "-1"; sleep.dispatch("input");
  h.dialog.close(); await h.dialog.open();
  expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
  expect(h.element.innerHTML).toContain("Unsaved settings");
  click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledExactlyOnceWith("configure", {
    settings: { ...settings, startup: "with-abot", sleepIdleSeconds: -1 }, revision: "a".repeat(32) }, "dev");
});
test.each([false, true])("dirty draft retains its original revision across external save, refresh and reopen (initially empty: %s)", async initiallyEmpty => {
  vi.useFakeTimers(); const h = await dialogFixture();
  const originalRevision = initiallyEmpty ? null : "a".repeat(32);
  if (initiallyEmpty) {
    h.api.getManagedLlamaServer.mockResolvedValueOnce({ server: server({ configured: false, settings: null, revision: null }) });
    click(h.element, "refresh"); await settle();
    h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidate: { kind: "chat", model: settings.models[0] } } as any);
    for (const [field, value] of [["modelPath", "/synthetic/model.gguf"], ["alias", "chat"]]) {
      const input = h.element.querySelector('[data-llama-field="candidate:' + field + '"]')!; input.value = value!; input.dispatch("input");
    }
    click(h.element, "inspect-model"); await settle(); h.api.managedLlamaServerAction.mockClear();
  }
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; sleep.value = "120"; sleep.dispatch("input");
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ revision: "b".repeat(32), settings: { ...settings, port: 9090 } }) });
  await vi.advanceTimersByTimeAsync(5000); h.dialog.close(); await h.dialog.open();
  h.api.managedLlamaServerAction.mockRejectedValue(Object.assign(new Error("conflict"), { code: "server_settings_changed" }));
  click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls[0]![1]).toMatchObject({ revision: originalRevision, settings: { port: 8080, sleepIdleSeconds: 120 } });
  expect(h.element.innerHTML).toContain("server_settings_changed");
  click(h.element, "refresh"); await settle(); click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls[1]![1]).toMatchObject({ revision: originalRevision });
});
test("clean refresh and successful save advance the revision used by the next draft", async () => {
  const h = await dialogFixture();
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ revision: "b".repeat(32) }) });
  click(h.element, "refresh"); await settle();
  const edit = () => { const input = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; input.value = "120"; input.dispatch("input"); };
  edit(); h.api.managedLlamaServerAction.mockResolvedValue({ server: server({ revision: "c".repeat(32), settings: { ...settings, sleepIdleSeconds: 120 } }) });
  click(h.element, "save"); await settle(); edit(); click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls.map(call => (call[1] as any).revision)).toEqual(["b".repeat(32), "c".repeat(32)]);
});
test.each(["conflict", "lost-response"])("explicit discard recovers from %s without retrying a write or starting the server", async failure => {
  const h = await dialogFixture();
  expect(h.element.querySelector('[data-llama-action="discard"]')!.disabled).toBe(true);
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; sleep.value = "120"; sleep.dispatch("input");
  const latest = server({ revision: "b".repeat(32), settings: { ...settings,
    port: failure === "conflict" ? 9090 : 8080, sleepIdleSeconds: failure === "conflict" ? 60 : 120 } });
  h.api.getManagedLlamaServer.mockResolvedValue({ server: latest });
  h.api.managedLlamaServerAction.mockRejectedValueOnce(Object.assign(new Error("synthetic save failure"), {
    code: failure === "conflict" ? "server_settings_changed" : "network_error" }));
  click(h.element, "save"); await settle(); click(h.element, "refresh"); await settle();
  expect(h.element.innerHTML).toContain("Unsaved settings");
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.value).toBe("120");
  expect(h.element.querySelector('[data-llama-action="start"]')!.disabled).toBe(true);
  const reads = h.api.getManagedLlamaServer.mock.calls.length;
  click(h.element, "discard"); await settle();
  expect(h.api.getManagedLlamaServer).toHaveBeenCalledTimes(reads + 1);
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledTimes(1);
  expect(h.element.innerHTML).not.toContain("Unsaved settings");
  expect(h.element.querySelector('[data-llama-field="port"]')!.value).toBe(String(latest.settings.port));
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.value).toBe(String(latest.settings.sleepIdleSeconds));
  expect(h.element.querySelector('[data-llama-action="start"]')!.disabled).toBe(false);
  expect(h.element.querySelector('[data-llama-action="discard"]')!.disabled).toBe(true);
  const next = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; next.value = "180"; next.dispatch("input");
  click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls[1]![1]).toMatchObject({ revision: latest.revision, settings: { port: latest.settings.port, sleepIdleSeconds: 180 } });
});
test("failed discard reload retains both draft fields and their original revision", async () => {
  const h = await dialogFixture();
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; sleep.value = "150"; sleep.dispatch("input");
  h.api.getManagedLlamaServer.mockRejectedValueOnce(new Error("unavailable"));
  click(h.element, "discard"); await settle();
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.value).toBe("150");
  expect(h.element.innerHTML).toContain("Unsaved settings");
  expect(h.element.querySelector('[data-llama-action="discard"]')!.disabled).toBe(false);
  expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
  click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls[0]![1]).toMatchObject({ revision: "a".repeat(32), settings: { sleepIdleSeconds: 150 } });
});
test("discard response arriving after close and reopen cannot replace a retained draft", async () => {
  const h = await dialogFixture(), late = deferred();
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; sleep.value = "150"; sleep.dispatch("input");
  h.api.getManagedLlamaServer.mockImplementationOnce(() => late.promise);
  click(h.element, "discard"); await settle(); h.dialog.close(); await h.dialog.open();
  late.resolve({ server: server({ revision: "b".repeat(32), settings: { ...settings, port: 9090 } }) }); await settle();
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.value).toBe("150");
  expect(h.element.querySelector('[data-llama-field="port"]')!.value).toBe("8080");
  click(h.element, "save"); await settle();
  expect(h.api.managedLlamaServerAction.mock.calls[0]![1]).toMatchObject({ revision: "a".repeat(32) });
});
test("earlier managed engine has a reachable explicit Stop, without starting the new server", async () => {
  const h = await dialogFixture();
  h.api.getManagedLlamaServer.mockResolvedValueOnce({ server: server({ legacyOwnsProcess: true }) });
  click(h.element, "refresh"); await settle(); click(h.element, "stop-legacy"); await settle();
  expect(h.api.managedLlamaAction).toHaveBeenCalledExactlyOnceWith("stop", {}, "dev");
  expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
});
test("late start response cannot undo newer Stop state; late response from another environment is discarded", async () => {
  const h = await dialogFixture(), wait = deferred();
  h.api.managedLlamaServerAction.mockImplementationOnce(() => wait.promise);
  click(h.element, "start"); await settle(); click(h.element, "stop"); await settle();
  const before = h.changed.mock.calls.length;
  wait.resolve({ server: server({ phase: "ready", ownsProcess: true }) }); await settle();
  expect(h.changed).toHaveBeenCalledTimes(before);
  expect(h.element.querySelector('[data-llama-action="start"]')!.disabled).toBe(false);
  const late = deferred(); h.api.getManagedLlamaServer.mockImplementationOnce(() => late.promise);
  click(h.element, "refresh"); h.environment("prod"); await h.dialog.open();
  const after = h.changed.mock.calls.length; late.resolve({ server: server({ phase: "error" }) }); await settle();
  expect(h.changed).toHaveBeenCalledTimes(after);
});
test("background polling updates focused buttons while retaining an edited settings field", async () => {
  vi.useFakeTimers(); const h = await dialogFixture();
  h.element.querySelector('[data-llama-action="refresh"]')!.focus();
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ phase: "ready", ownsProcess: true }) });
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.element.querySelector('[data-llama-action="stop"]')!.disabled).toBe(false);
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server() }); click(h.element, "refresh"); await settle();
  const field = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!;
  field.focus(); field.value = "123"; field.dispatch("input"); await vi.advanceTimersByTimeAsync(5000);
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')).toBe(field); expect(field.value).toBe("123");
});
test("empty discovery explains the runtime location without changing or saving a draft", async () => {
  const h = await dialogFixture();
  const empty = () => h.element.querySelector(".llama-server-discovery-empty");
  expect(empty()).toBeNull();
  const sleep = h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!; sleep.value = "150"; sleep.dispatch("input");
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidates: [], skipped: [] } as any);
  click(h.element, "discover"); await settle();
  expect(empty()!.getAttribute("role")).toBe("status");
  expect(empty()!.textContent).toContain("where ABot is running");
  expect(h.element.querySelector('[data-llama-field="sleepIdleSeconds"]')!.value).toBe("150");
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledExactlyOnceWith("discover", {}, "dev");
  click(h.element, "refresh"); await settle(); expect(empty()).not.toBeNull();
  h.dialog.close(); h.environment("prod"); await h.dialog.open(); expect(empty()).toBeNull();
});
test("a new discovery clears old empty feedback and distinguishes errors and skipped models", async () => {
  const h = await dialogFixture();
  const empty = () => h.element.querySelector(".llama-server-discovery-empty");
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidates: [], skipped: [] } as any);
  click(h.element, "discover"); await settle(); expect(empty()).not.toBeNull();
  h.api.managedLlamaServerAction.mockRejectedValueOnce(Object.assign(new Error("fixture"), { code: "managed_server_failed" }));
  click(h.element, "discover"); expect(empty()).toBeNull(); await settle();
  expect(h.element.innerHTML).toContain("managed_server_failed"); expect(empty()).toBeNull();
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidates: [], skipped: [{ alias: "broken", reason: "unsupported" }] } as any);
  click(h.element, "discover"); await settle();
  expect(empty()).toBeNull(); expect(h.element.querySelector('[data-llama-section="skipped"]')!.textContent).toContain("broken");
  expect(h.element.innerHTML).not.toContain("managed_server_failed");
});
test("Ollama discovery list keeps scroll and expanded sections through unchanged and changed polls", async () => {
  vi.useFakeTimers(); const h = await dialogFixture();
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidates: [{ kind: "chat", model: settings.models[0] }], skipped: [] } as any);
  const details = h.element.querySelector("details")!; details.open = true;
  click(h.element, "discover"); await settle();
  const list = h.element.querySelector(".llama-server-candidates")!;
  expect(h.element.querySelector(".llama-server-discovery-empty")).toBeNull();
  h.element.scrollTop = 130;
  h.element.querySelector(".runtime-setup-content")!.scrollTop = 460;
  h.element.querySelector(".llama-server-panel")!.scrollTop = 310;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.element.querySelector(".llama-server-candidates")).toBe(list);
  h.api.getManagedLlamaServer.mockResolvedValue({ server: server({ phase: "error", errorCode: "fixture" }) });
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.element.scrollTop).toBe(130);
  expect(h.element.querySelector(".runtime-setup-content")!.scrollTop).toBe(460);
  expect(h.element.querySelector(".llama-server-panel")!.scrollTop).toBe(310);
  expect(h.element.querySelector("details")!.open).toBe(true);
  expect(h.element.querySelector(".llama-server-candidates")!.textContent).toContain("chat");
});
test("inserting or removing skipped models preserves the identity of expanded details", async () => {
  const h = await dialogFixture();
  const section = (id: string) => h.element.querySelector('[data-llama-section="' + id + '"]')!;
  section("models").open = true; section("advanced").open = true;
  h.element.querySelector(".runtime-setup-content")!.scrollTop = 450;
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidates: [], skipped: [{ alias: "unavailable", reason: "fixture" }] } as any);
  click(h.element, "discover"); await settle();
  expect(section("models").open).toBe(true); expect(section("advanced").open).toBe(true); expect(section("skipped").open).toBe(false);
  expect(h.element.querySelector(".runtime-setup-content")!.scrollTop).toBe(450);
  section("advanced").open = false; section("skipped").open = true;
  h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidates: [], skipped: [] } as any);
  click(h.element, "discover"); await settle();
  expect(section("skipped")).toBeNull(); expect(section("advanced").open).toBe(false); expect(section("models").open).toBe(true);
});
function chooseManagedModelRoute(container: FakeElement) {
  const route = container.querySelector('[data-runtime-setup-field="execution-policy"][value="execution-agent-v1"]')!;
  const next = () => container.querySelector('[data-model-action="next"], .runtime-setup-action[type="submit"]')!;
  expect(next().disabled).toBe(true);
  route.dispatch("input");
  route.dispatch("change");
  expect(next().disabled).toBe(false);
}
test("Models wizard selects a catalog model explicitly and saves its server revision without a credential", async () => {
  const api = client(); api.getManagedLlamaServer.mockResolvedValue({ server: server({ phase: "ready", ownsProcess: true }) });
  const h = createModelWizardHarness({ managedLlamaClient: api }); closers.push(h.wizard.dispose);
  await h.wizard.open(); h.choose("new:llamacpp"); h.click("next");
  const mode = h.dialog.querySelector('[data-managed-llama-field="mode"]')!; mode.value = "managed"; mode.dispatch("change"); await settle();
  const alias = h.dialog.querySelector('[data-managed-llama-field="alias"]')!; alias.value = "chat"; alias.dispatch("change");
  h.dialog.querySelector('[data-managed-llama-action="use"]')!.dispatch("click"); await settle();
  chooseManagedModelRoute(h.dialog);
  h.click("next"); h.click("finish"); await h.settled();
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toMatchObject({ model: "chat", managedLlama: true, executionPolicy: "execution-agent-v1", managedLlamaRevision: "a".repeat(32) });
  expect(h.requests[0]).not.toHaveProperty("apiKey"); expect(api.managedLlamaServerAction).not.toHaveBeenCalled();
});
async function selectOnboardingManagedModel() {
  const h = createModelWizardHarness(); h.wizard.dispose();
  const container = h.document.createElement("section"), region = h.document.createElement("section"); h.root.append(container); h.root.append(region);
  const api = client(); api.getManagedLlamaServer.mockResolvedValue({ server: server({ phase: "ready", ownsProcess: true }) });
  const setup = { status: "required" as const, configExists: false, defaultContextWindowTokens: 32768,
    providers: [
      { id: "llamacpp" as const, label: "llama.cpp", requiresApiKey: false, credentialConfigured: false },
      { id: "openai" as const, label: "OpenAI", requiresApiKey: true, credentialConfigured: false },
    ] };
  const saveSetup = vi.fn(async (_input: unknown) => ({ setup, activation: { status: "ready" as const } }));
  const guide = createRuntimeSetupGuide({ container: container as unknown as HTMLElement, conversationRegion: region as unknown as HTMLElement,
    managedLlamaClient: api, loadSetup: async () => ({ setup }), saveSetup, applySetup: async () => ({ activation: { status: "ready" } }),
    loadEmbeddingStatus: async () => ({}), discoverEmbeddingModels: async () => ({}), saveEmbedding: async () => ({}),
    loadPlugins: async () => ({ plugins: [] }), setPlugin: async () => ({}) });
  closers.push(guide.dispose); guide.bind(); guide.render({ status: "setup_required", showGuide: true }); await settle();
  container.querySelector('[data-runtime-setup-field="provider"][value="llamacpp"]')!.dispatch("change"); container.querySelector("form")!.dispatch("submit");
  const mode = container.querySelector('[data-managed-llama-field="mode"]')!; mode.value = "managed"; mode.dispatch("change"); await settle();
  const alias = container.querySelector('[data-managed-llama-field="alias"]')!; alias.value = "chat"; alias.dispatch("change");
  container.querySelector('[data-managed-llama-action="use"]')!.dispatch("click"); await settle();
  chooseManagedModelRoute(container);
  return { container, saveSetup };
}
test("onboarding drops the managed server context when switching providers", async () => {
  const { container, saveSetup } = await selectOnboardingManagedModel();
  const context = () => container.querySelector('[data-runtime-setup-field="context-window"]')!.value;
  const back = () => container.querySelector('[data-runtime-setup-action="back"]')!.dispatch("click");
  expect(context()).toBe("4096");
  back();
  container.querySelector('[data-runtime-setup-field="provider"][value="openai"]')!.dispatch("change");
  container.querySelector("form")!.dispatch("submit");
  expect(context()).toBe("256000");
  expect(saveSetup).not.toHaveBeenCalled();
});
test("onboarding forwards the selected server revision through the normal save path", async () => {
  const { container, saveSetup } = await selectOnboardingManagedModel();
  container.querySelector("form")!.dispatch("submit"); await settle();
  expect(saveSetup).toHaveBeenCalledOnce(); expect(saveSetup.mock.calls[0]![0]).toMatchObject({ managedLlama: true, executionPolicy: "execution-agent-v1", managedLlamaRevision: "a".repeat(32), model: "chat" });
});
test("checking the same managed model updates its status in place without selecting or saving it", async () => {
  const h = createModelWizardHarness();
  h.wizard.dispose();
  const container = h.document.createElement("section");
  h.root.append(container);
  const api = client();
  const response = { server: server({ phase: "ready" }) };
  api.getManagedLlamaServer.mockResolvedValue(response);
  const saveEmbedding = vi.fn(async () => ({}));
  const guide = createRuntimeSetupGuide({
    container: container as unknown as HTMLElement,
    conversationRegion: h.document.createElement("section") as unknown as HTMLElement,
    managedLlamaClient: api,
    loadSetup: async () => ({ setup: {
      status: "ready", configExists: true, defaultContextWindowTokens: 4096,
      providers: [{ id: "ollama", label: "Ollama", requiresApiKey: false, credentialConfigured: false }],
      existingModel: { provider: "ollama", model: "chat" },
    } }),
    loadEmbeddingStatus: async () => ({ status: { providers: [{ id: "local", type: "ollama" }] } }),
    saveEmbedding, saveSetup: vi.fn(), applySetup: vi.fn(), discoverEmbeddingModels: vi.fn(),
    loadPlugins: vi.fn(), setPlugin: vi.fn(),
  });
  closers.push(guide.dispose);
  guide.bind();
  guide.render({ status: "setup_required", showGuide: true });
  await settle();
  const check = () => container.querySelector('[data-runtime-setup-action="embedding-refresh-managed"]')!;
  const field = () => container.querySelector('[data-runtime-setup-field="embedding-model"]')!;
  const model = field();
  const result = () => container.querySelector("[data-managed-embedding]")!.textContent;
  expect(result()).toContain("embed is ready");
  expect(result()).not.toContain("Start the local server");
  const pending = deferred();
  api.getManagedLlamaServer.mockReturnValueOnce(pending.promise);
  check().focus();
  check().dispatch("click");
  expect(result()).toContain("Checking…");
  expect(check().disabled).toBe(true);
  expect(field()).toBe(model);
  pending.resolve(response);
  await settle();
  expect(result()).toContain("Checked ");
  expect(check().disabled).toBe(false);
  expect(h.document.activeElement).toBe(check());
  expect(field()).toBe(model);
  expect(model.value).toBe("");
  expect(container.querySelector("[data-wizard-footer]")!.inert).toBe(false);
  expect(api.getManagedLlamaServer).toHaveBeenCalledTimes(2);
  expect(api.managedLlamaServerAction).not.toHaveBeenCalled();
  expect(saveEmbedding).not.toHaveBeenCalled();
});

test("managed checks explain missing, stopped and unreachable servers and allow retry", async () => {
  const read = vi.fn(async (): Promise<any> => ({ server: server() }));
  const step = createEmbeddingSetupStep({
    container: { querySelector: () => null }, getEnvironmentId: () => "dev",
    loadStatus: async () => ({}), loadManagedServer: read, onChange: vi.fn(),
  });
  await step.load();
  const check = async () => { step.click("embedding-refresh-managed"); await settle(); return step.markup(); };
  expect(await check()).toContain("Start the llama.cpp server");
  read.mockResolvedValueOnce({ server: server({ settings: null }) });
  expect(await check()).toContain("No embedding model configured");
  read.mockRejectedValueOnce(new Error("offline"));
  expect(await check()).toContain("Couldn’t check the server");
  read.mockResolvedValueOnce({ server: server({ phase: "ready", settings: { embedding: { alias: "demo<x>" } } }) });
  const html = await check();
  expect(html).toContain("demo&lt;x&gt; is ready");
  expect(html).not.toContain("Couldn’t check");
  expect(step.state.managedLlamaEmbedding).toBe(false);
  step.reset();
  expect(step.state.managedCheck).toBeNull();
});

test("managed embeddings require explicit selection and save; editing returns to manual without a hidden credential flag", async () => {
  const changes = vi.fn(), requests: any[] = [];
  const step = createEmbeddingSetupStep({ container: { querySelector: () => null }, getEnvironmentId: () => "dev",
    loadStatus: async () => ({ status: { enabled: false, providers: [] } }), loadManagedServer: async () => ({ server: server({ phase: "ready" }) }),
    discoverModels: vi.fn(), saveEmbedding: async (input: any) => { requests.push({ ...input }); return { status: { enabled: true, model: input.model } }; },
    onChange: changes, onComplete: vi.fn() });
  await step.load(); expect(requests).toEqual([]); step.click("embedding-managed");
  expect(step.markup()).not.toContain('data-runtime-setup-field="embedding-key"');
  await step.submit(); expect(requests[0]).toMatchObject({ managedLlamaEmbedding: true, managedLlamaRevision: "a".repeat(32), useApiKey: true });
  expect(requests[0]).not.toHaveProperty("apiKey");
  step.click("embedding-managed"); const before = changes.mock.calls.length; step.input("embedding-model", "manual-model");
  expect(changes).toHaveBeenCalledTimes(before + 1); expect(step.state.managedLlamaEmbedding).toBe(false); expect(step.state.useApiKey).toBe(false);
  expect(step.markup()).toContain('data-runtime-setup-field="embedding-key"');
  await step.submit(); expect(requests[1]).not.toHaveProperty("managedLlamaEmbedding"); expect(requests[1].useApiKey).toBe(false);
});
test.each([true, false])("embedding retries adopt only a verified saved-provider receipt (valid: %s)", async validReceipt => {
  const requests: any[] = [], resolved: any[] = [], onComplete = vi.fn();
  const handoff = managedEmbeddingHandoff({ embeddingConnection: () => ({ model: "embed", baseUrl: "http://127.0.0.1:8081",
    contextWindowTokens: 4096, apiKey: "server-only-secret", revision: "a".repeat(32) }) });
  const step = createEmbeddingSetupStep({ container: { querySelector: () => null }, getEnvironmentId: () => "dev",
    loadStatus: async () => ({ status: { enabled: false, providers: [] } }), loadManagedServer: async () => ({ server: server({ phase: "ready" }) }),
    discoverModels: vi.fn(), saveEmbedding: async (input: any) => {
      requests.push({ ...input }); resolved.push(handoff(input));
      if (requests.length === 1) throw Object.assign(new Error("probe failed"), { payload: {
        providerSaved: true, savedProvider: { id: validReceipt ? input.newProviderId : "wrong-provider", type: "llamacpp", credentialConfigured: true } } });
      return { status: { enabled: true, providerId: "llamacpp-embedding", model: input.model } };
    }, onChange: vi.fn(), onComplete });
  await step.load(); step.click("embedding-managed"); await step.submit();
  expect(onComplete).not.toHaveBeenCalled(); expect(step.state.managedLlamaEmbedding).toBe(!validReceipt);
  await step.submit(); expect(onComplete).toHaveBeenCalledOnce();
  if (validReceipt) {
    expect(requests[1]).toEqual({ providerId: "llamacpp-embedding", model: "embed" });
    expect(resolved[1]).not.toHaveProperty("apiKey");
  } else expect(requests[1]).toMatchObject({ managedLlamaEmbedding: true, provider: "llamacpp" });
  expect(step.state.managedLlamaEmbedding).toBe(false);
  expect(step.markup()).not.toContain("server-only-secret");
});

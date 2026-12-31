import { afterEach, expect, test, vi } from "vitest";
import { createModelWizardHarness, type FakeElement } from "./support/model-setup-wizard-harness.js";

const chat = { alias: "local", modelPath: "/fixture/test.gguf", contextTokens: 4096, gpuLayers: 0 };
const ready = { configured: true, supported: true, installation: "installed", phase: "ready", ownsProcess: true,
  settings: { startup: "manual", port: 8080, sleepIdleSeconds: 60, maxLoadedModels: 2, models: [chat], embedding: null },
  revision: "a".repeat(32) };
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); vi.useRealTimers(); });
async function settle() { for (let n = 0; n < 50; n++) await Promise.resolve(); }
async function setup(server = ready) {
  const api = {
    getManagedLlamaServer: vi.fn(async () => ({ server })),
    managedLlamaServerAction: vi.fn(), managedLlamaAction: vi.fn(), getManagedLlamaStatus: vi.fn(),
  };
  const h = createModelWizardHarness({ managedLlamaClient: api });
  closers.push(h.wizard.dispose);
  await h.wizard.open();
  h.choose("managed:llamacpp");
  h.click("next");
  await settle();
  const manual = h.dialog.querySelector("[data-local-manual]")!;
  expect(manual.disabled).toBe(true);
  expect(manual.hidden).toBe(true);
  h.dialog.querySelector('[data-managed-llama-action="manage"]')!.dispatch("click");
  await settle();
  const serverDialog = h.document.body.querySelector(".llama-server-dialog")!;
  const action = (name: string) => serverDialog.querySelector('[data-llama-action="' + name + '"]')!;
  return { ...h, api, serverDialog, action };
}
function selectManual(dialog: FakeElement) {
  const mode = dialog.querySelector('[data-managed-llama-field="mode"]')!;
  mode.value = "manual";
  mode.dispatch("change");
  expect(dialog.querySelector("[data-local-manual]")!.disabled).toBe(false);
  expect(dialog.querySelector("[data-local-manual]")!.hidden).toBe(false);
}
test("Use in the server dialog returns the selected chat model without saving, and changing routes clears it", async () => {
  const h = await setup();
  h.action("use").dispatch("click");
  await settle();
  expect(h.serverDialog.open).toBe(false);
  expect(h.dialog.querySelector(".managed-llama-summary")?.textContent).toContain("local");
  expect(h.field("model-id")!.value).toBe("local");
  expect(h.api.managedLlamaServerAction).not.toHaveBeenCalled();
  selectManual(h.dialog);
  expect(h.field("model-id")!.value).toBe("");
  expect(h.requests).toEqual([]);
});
test("the server cannot silently change the selected model while the dialog is focused", async () => {
  vi.useFakeTimers();
  const h = await setup();
  h.serverDialog.querySelector('[data-llama-field="chatAlias"]')!.focus();
  h.api.getManagedLlamaServer.mockResolvedValue({ server: { ...ready, revision: "b".repeat(32),
    settings: { ...ready.settings, models: [{ ...chat, alias: "other" }] } } });
  await vi.advanceTimersByTimeAsync(5000);
  h.action("use").dispatch("click");
  await settle();
  expect(h.dialog.textContent).toContain("The server settings changed");
  expect(h.dialog.querySelector(".managed-llama-summary")).toBeNull();
  expect(h.dialog.querySelector('[data-model-action="next"]')!.disabled).toBe(true);
  expect(h.requests).toEqual([]);
});
test("manual GGUF fields survive a duplicate but do not leak from a chat model into the next embedding", async () => {
  const h = await setup({ ...ready, phase: "stopped", ownsProcess: false });
  const candidate = (key: string) => h.serverDialog.querySelector('[data-llama-field="candidate:' + key + '"]')!;
  const edit = (fields: Record<string, string>) => {
    for (const [key, value] of Object.entries(fields)) {
      const input = candidate(key);
      input.value = value;
      input.dispatch("input");
    }
  };
  const inspect = async (kind: string, model: object) => {
    h.api.managedLlamaServerAction.mockResolvedValueOnce({ candidate: { kind, model } });
    h.action("inspect-model").dispatch("click");
    await settle();
  };
  const source = { alias: chat.alias, modelPath: "/fixture/second.gguf", templatePath: "/fixture/chat.jinja", projectorPath: "/fixture/vision.gguf" };
  edit(source);
  await inspect("chat", { ...chat, ...source });
  expect(h.serverDialog.textContent).toContain("already selected");
  for (const [key, value] of Object.entries(source)) expect(candidate(key).value).toBe(value);

  const second = { ...chat, ...source, alias: "second", templateSha256: "f".repeat(64) };
  edit({ alias: second.alias });
  await inspect("chat", second);
  for (const key of Object.keys(source)) expect(candidate(key).value).toBe("");
  expect(h.action("inspect-model").disabled).toBe(true);

  const next = { alias: "index", modelPath: "/fixture/embedding.gguf" };
  const embedding = { ...chat, ...next, port: 8081, batchTokens: 512, pooling: "mean" };
  edit(next);
  await inspect("embedding", embedding);
  expect(h.api.managedLlamaServerAction.mock.calls.at(-1)?.slice(0, 2)).toEqual(["inspect-model", next]);
  expect(candidate("modelPath").value).toBe("");
  h.action("save").dispatch("click");
  await settle();
  expect(h.api.managedLlamaServerAction.mock.calls.at(-1)?.[1].settings).toMatchObject({
    models: [chat, second], embedding,
  });
});
test("Ollama search groups roles and adds the filtered result by identity without downloading an engine", async () => {
  const h = await setup({ ...ready, installation: "missing", phase: "stopped", ownsProcess: false });
  h.api.managedLlamaServerAction.mockResolvedValue({
    catalogHost: "wsl_guest",
    candidates: [{ kind: "chat", model: chat }, { kind: "embedding", model: { ...chat, alias: "index" } },
      { kind: "chat", model: { ...chat, alias: "target" } }],
    skipped: [{ alias: "missing", reason: "No usable built-in chat template." }],
  });
  h.action("discover").dispatch("click");
  await settle();
  expect(h.serverDialog.textContent).toContain("WSL");
  const results = h.serverDialog.querySelector(".llama-server-candidates")!;
  expect(results.textContent).toContain("Chat · 2");
  expect(results.textContent).toContain("Embeddings for memory and search · 1");
  expect(results.textContent).toContain("No usable built-in chat template.");
  const search = h.serverDialog.querySelector('[data-llama-field="search"]')!;
  search.value = "Targ";
  search.dispatch("input");
  expect(results.textContent).not.toContain("index");
  h.action("add-candidate:2").dispatch("click");
  await settle();
  expect(h.serverDialog.querySelectorAll(".llama-server-model").at(-1)?.textContent).toContain("target");
  expect(h.serverDialog.textContent).toContain("Install the engine before saving");
  expect(h.action("save").disabled).toBe(true);
  expect(h.api.managedLlamaServerAction).toHaveBeenCalledTimes(1);
});
test.each([["wsl_guest", "inside WSL"], ["container", "inside the container"]])(
  "an empty %s scan offers the direct Ollama route without saving or losing the local draft",
  async (catalogHost, hint) => {
    const h = await setup({ ...ready, phase: "stopped", ownsProcess: false });
    const port = () => h.serverDialog.querySelector('[data-llama-field="port"]')!;
    port().value = "9095";
    port().dispatch("input");
    h.api.managedLlamaServerAction.mockResolvedValue({ catalogHost, candidates: [], skipped: [] });
    h.action("discover").dispatch("click");
    await settle();
    expect(h.serverDialog.querySelector(".llama-server-discovery-empty")?.textContent).toContain(hint);
    h.action("ollama").dispatch("click");
    await settle();
    expect(h.serverDialog.open).toBe(false);
    expect(h.field("ollama-base-url")!.value).toContain("11434");
    expect(h.field("model-id")!.value).toBe("");
    h.click("back");
    h.choose("managed:llamacpp");
    h.click("next");
    await settle();
    h.dialog.querySelector('[data-managed-llama-action="manage"]')!.dispatch("click");
    await settle();
    expect(port().value).toBe("9095");
    expect(h.api.managedLlamaServerAction).toHaveBeenCalledTimes(1);
    expect(h.requests).toEqual([]);
  },
);
test("a server that stops between selection and handoff cannot be saved", async () => {
  const h = await setup();
  h.api.getManagedLlamaServer.mockResolvedValue({ server: { ...ready, phase: "stopped", ownsProcess: false } });
  h.action("use").dispatch("click");
  await settle();
  expect(h.dialog.querySelector(".managed-llama-summary")).toBeNull();
  expect(h.dialog.querySelector('[data-model-action="next"]')!.disabled).toBe(true);
  expect(h.requests).toEqual([]);
});

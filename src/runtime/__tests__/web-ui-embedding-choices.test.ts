import { expect, test, vi } from "vitest";
import { createBuiltInModelProviderAdapterRegistry } from "../../model-gateway/providers/registry.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { canDiscoverEmbeddingModels } from "../../web-ui/app/lib/embedding-model-discovery.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createEmbeddingSetupStep } from "../../web-ui/app/components/runtime-setup/embedding.js";
import { createMemoryEmbeddingDialogHarness } from "./support/memory-embedding-dialog-harness.js";
import { createGuideHarness, setupSnapshot } from "./support/runtime-setup-guide-harness.js";

const suggested = "embed:latest";
const choice = '[data-runtime-setup-field="embedding-choice"]';
const discover = '[data-runtime-setup-action="embedding-discover"]';

test("embedding discovery mirrors built-in adapters and still allows custom catalogs", () => {
  const adapters = createBuiltInModelProviderAdapterRegistry({ ollamaUrl: "http://127.0.0.1:11434" });
  for (const adapter of adapters.list()) {
    expect(canDiscoverEmbeddingModels(adapter.type), adapter.type).toBe(Boolean(adapter.listEmbeddingModels));
  }
  expect(canDiscoverEmbeddingModels("custom-catalog")).toBe(true);
});

test("OpenAI onboarding accepts a manual model ID without offering unsupported discovery", async () => {
  const h = createGuideHarness({
    loadSetup: async () => ({ setup: {
      ...setupSnapshot, status: "ready", existingModel: { provider: "openai", model: "chat" },
    } }),
    loadEmbeddingStatus: async () => ({ status: {
      enabled: false, providers: [{ id: "team-cloud", type: "openai" }],
    } }),
  });
  await h.open();
  expect(h.container.innerHTML).toContain("Enter the model ID manually");
  expect(h.container.innerHTML).not.toContain('data-runtime-setup-action="embedding-discover"');
  h.click("embedding-discover");
  expect(h.discoverEmbeddingModels).not.toHaveBeenCalled();
  expect(h.submitAction.disabled).toBe(true);
  h.inputEmbeddingModel("my-embedding");
  expect(h.submitAction.disabled).toBe(false);
  h.submit();
  await h.ready();
  expect(h.saveEmbedding).toHaveBeenCalledExactlyOnceWith({ providerId: "team-cloud", model: "my-embedding" });
});

test("opening a new connection does not copy a configured model into the new provider", async () => {
  const h = createMemoryEmbeddingDialogHarness({
    loadStatus: async () => ({
      status: {
        enabled: true,
        providerId: "llamacpp",
        model: "private-local-name",
        providers: [{ id: "llamacpp", type: "llamacpp" }],
      },
    }),
  });
  await h.controller.open();
  expect(h.dialog.innerHTML).toContain('value="new:openai" selected');
  expect(h.dialog.innerHTML).not.toContain("private-local-name");
  expect(h.dialog.innerHTML).toContain("Enter the model ID manually");
  expect(h.dialog.querySelector('button[type="submit"]')!.disabled).toBe(true);
  expect(h.dependencies.saveConnection).not.toHaveBeenCalled();
});

test("a single result needs selection and a separate submit before probing", async () => {
  const h = createMemoryEmbeddingDialogHarness({
    discoverModels: async () => ({ catalog: { supported: true, models: [suggested] } }),
  });
  await h.controller.open();
  h.choose("local");
  h.dialog.querySelector(discover)!.dispatch("click");
  await h.ready();
  const row = h.dialog.querySelector(choice)!;
  const submit = h.dialog.querySelector('button[type="submit"]')!;
  expect(row.type).toBe("radio");
  expect(h.dialog.querySelector("datalist")).toBeNull();
  expect(h.field("embedding-model").hasAttribute("list")).toBe(false);
  expect(row.value).toBe(suggested);
  expect(row.hasAttribute("checked")).toBe(false);
  expect(h.field("embedding-model").value).toBe("");
  expect(submit.disabled).toBe(true);
  row.dispatch("change");
  expect(h.field("embedding-model").value).toBe(suggested);
  expect(submit.disabled).toBe(false);
  expect(h.dependencies.saveConnection).not.toHaveBeenCalled();
  h.submit();
  await h.ready();
  expect(h.requests[0].input).toEqual({ providerId: "local", model: suggested });
  expect(h.dependencies.applyConfiguration).not.toHaveBeenCalled();
});

test("manual edits deselect suggestions and changing connection discards stale IDs and credentials", async () => {
  const h = createMemoryEmbeddingDialogHarness({
    discoverModels: async () => ({
      catalog: { supported: true, models: [suggested, suggested, 'x"><img src=x>'] },
    }),
  });
  await h.controller.open();
  h.choose("local");
  h.dialog.querySelector(discover)!.dispatch("click");
  await h.ready();
  expect(h.dialog.querySelectorAll(choice)).toHaveLength(2);
  expect(h.dialog.querySelector("img")).toBeNull();
  const row = h.dialog.querySelector(choice)!;
  row.dispatch("change");
  expect(row).toMatchObject({ checked: true });
  h.input("embedding-model", "custom");
  expect(row).toMatchObject({ checked: false });
  h.choose("cloud");
  expect(h.dialog.querySelector(choice)).toBeNull();
  expect(h.dialog.querySelector(discover)).toBeNull();
  expect(h.dialog.innerHTML).toContain("Enter the model ID manually");
  expect(h.field("embedding-model").value).toBe("");
  h.input("embedding-key", "private-key");
  h.input("embedding-model", "cloud-embedding");
  h.choose("local");
  expect(h.dialog.querySelector(discover)).not.toBeNull();
  expect(h.field("embedding-model").value).toBe("");
  h.choose("cloud");
  expect(h.field("embedding-key").value).toBe("");
  expect(h.field("embedding-model").value).toBe("");
  expect(h.dependencies.saveConnection).not.toHaveBeenCalled();
});

test("an empty catalog in onboarding leaves manual entry and skipping available", async () => {
  const h = createGuideHarness({
    loadSetup: async () => ({
      setup: {
        ...setupSnapshot, status: "ready",
        existingModel: { provider: "ollama", model: "chat" },
      },
    }),
    discoverEmbeddingModels: async () => ({ catalog: { supported: true, models: [] } }),
  });
  await h.open();
  h.click("embedding-discover");
  await h.ready();
  expect(h.submitAction.disabled).toBe(true);
  expect(h.container.innerHTML).not.toContain("embedding-choice");
  h.inputEmbeddingModel("manual");
  expect(h.submitAction.disabled).toBe(false);
  h.inputEmbeddingModel("");
  expect(h.submitAction.disabled).toBe(true);
  h.click("skip-embedding");
  await h.ready();
  expect(h.saveEmbedding).not.toHaveBeenCalled();
});

test("only the matching llama.cpp connection offers inspected IDs, without claiming embedding support", async () => {
  const saveEmbedding = vi.fn(async () => ({ status: { enabled: true } }));
  const discoverModels = vi.fn();
  const step = createEmbeddingSetupStep({
    container: { querySelector: () => null },
    getEnvironmentId: () => "prod",
    getPreferredProvider: () => "llamacpp",
    getConnectionModels: () => ["chat", suggested],
    loadStatus: async () => ({
      status: {
        providers: [{ id: "llamacpp", type: "llamacpp" }, { id: "other", type: "llamacpp" }],
      },
    }),
    discoverModels, saveEmbedding, onChange: vi.fn(), onComplete: vi.fn(),
  });
  await step.load();
  expect(step.markup()).toContain(suggested);
  expect(step.markup()).not.toContain("datalist");
  expect(step.canSubmit()).toBe(false);
  step.change("embedding-choice", suggested);
  expect(step.canSubmit()).toBe(true);
  step.change("embedding-provider", "other");
  expect(step.markup()).not.toContain(suggested);
  step.change("embedding-choice", suggested);
  expect(step.canSubmit()).toBe(false);
  expect(saveEmbedding).not.toHaveBeenCalled();
  expect(discoverModels).not.toHaveBeenCalled();
  step.change("embedding-provider", "llamacpp");
  step.change("embedding-choice", suggested);
  await step.submit();
  expect(saveEmbedding).toHaveBeenCalledExactlyOnceWith({ providerId: "llamacpp", model: suggested });
});

test("a managed selection stays managed on refresh and is cleared if the server changes", async () => {
  const server = {
    phase: "ready",
    revision: "a".repeat(32),
    settings: { embedding: { alias: "managed-model", port: 8081 } },
  };
  const step = createEmbeddingSetupStep({
    container: { querySelector: () => null },
    getEnvironmentId: () => "prod",
    loadStatus: async () => ({ status: { providers: [] } }),
    loadManagedServer: async () => ({ server: { ...server } }),
    onChange: vi.fn(),
  });
  await step.load();
  step.click("embedding-managed");
  step.click("embedding-refresh-managed");
  await vi.waitFor(() => expect(step.state.busy).toBe(false));
  expect(step.state.managedLlamaEmbedding).toBe(true);
  expect(step.canSubmit()).toBe(true);
  server.revision = "b".repeat(32);
  step.click("embedding-refresh-managed");
  await vi.waitFor(() => expect(step.state.busy).toBe(false));
  expect(step.state.managedLlamaEmbedding).toBe(false);
  expect(step.state.model).toBe("");
  expect(step.canSubmit()).toBe(false);
});

import { describe, expect, test, vi } from "vitest";
import { createMemoryEmbeddingDialogHarness } from "./support/memory-embedding-dialog-harness.js";
import { createGuideHarness, setupSnapshot } from "./support/runtime-setup-guide-harness.js";

const model = "a:latest";
const catalog = (...models: string[]) => ({ catalog: { supported: true, models } });
type Discover = () => Promise<ReturnType<typeof catalog>>;
const failed = async () => { throw new Error("Offline"); };
const missing = async () => catalog("b:latest");
const unavailable = [
  { reason: "discovery failed", next: failed },
  { reason: "model disappeared", next: missing },
];

async function openOnboarding(discoverEmbeddingModels: Discover) {
  const h = createGuideHarness({
    loadSetup: async () => ({ setup: {
      ...setupSnapshot, status: "ready", existingModel: { provider: "ollama", model: "chat" },
    } }),
    discoverEmbeddingModels,
  });
  await h.open();
  return {
    discover: async () => { h.click("embedding-discover"); await h.ready(); },
    pick: () => h.chooseEmbeddingModel(model),
    type: h.inputEmbeddingModel,
    value: () => h.fields["embedding-model"].value,
    disabled: () => h.submitAction.disabled,
    submit: async () => { h.submit(); await h.ready(); },
    sent: () => h.saveEmbedding.mock.calls.map(([input]) => input.model),
  };
}

async function openConnection(discoverModels: Discover) {
  const h = createMemoryEmbeddingDialogHarness({ discoverModels });
  await h.controller.open();
  h.choose("local");
  return {
    discover: async () => {
      h.dialog.querySelector('[data-runtime-setup-action="embedding-discover"]')!.dispatch("click");
      await h.ready();
    },
    pick: () => h.field("embedding-choice").dispatch("change"),
    type: (value: string) => h.input("embedding-model", value),
    value: () => h.field("embedding-model").value,
    disabled: () => h.dialog.querySelector('button[type="submit"]')!.disabled,
    submit: async () => { h.submit(); await h.ready(); },
    sent: () => h.requests.map(({ input }) => input.model),
  };
}

describe.each([
  { form: "Onboarding", open: openOnboarding },
  { form: "Add connection", open: openConnection },
])("$form embedding discovery", ({ open }) => {
  test.each(unavailable)("blocks a stale pick until a manual retry when $reason", async ({ next }) => {
    const discover = vi.fn<Discover>().mockResolvedValueOnce(catalog(model))
      .mockResolvedValueOnce(catalog(model, "b:latest")).mockImplementationOnce(next);
    const h = await open(discover);
    await h.discover();
    h.pick();
    await h.discover();
    expect(h.value()).toBe(model);
    expect(h.disabled()).toBe(false);
    await h.discover();
    expect(h.value()).toBe("");
    expect(h.disabled()).toBe(true);
    await h.submit();
    expect(h.sent()).toEqual([]);
    h.type("manual");
    expect(h.disabled()).toBe(false);
    await h.submit();
    expect(h.sent()).toEqual(["manual"]);
  });

  test.each(unavailable)("keeps a retyped ID when $reason", async ({ next }) => {
    const h = await open(vi.fn<Discover>().mockResolvedValueOnce(catalog(model)).mockImplementationOnce(next));
    await h.discover();
    h.pick();
    h.type(model);
    await h.discover();
    expect(h.value()).toBe(model);
    expect(h.disabled()).toBe(false);
    await h.submit();
    expect(h.sent()).toEqual([model]);
  });
});

test("rediscovery never drops the saved onboarding model or saves it again", async () => {
  const h = createGuideHarness({
    loadSetup: async () => ({ setup: {
      ...setupSnapshot, status: "ready", existingModel: { provider: "ollama", model: "chat" },
    } }),
    loadEmbeddingStatus: async () => ({ status: {
      enabled: true, providerId: "ollama", model, providers: [{ id: "ollama", type: "ollama" }],
    } }),
    discoverEmbeddingModels: vi.fn<Discover>().mockResolvedValueOnce(catalog(model)).mockImplementationOnce(failed),
  });
  await h.open();
  h.click("embedding-discover");
  await h.ready();
  h.click("embedding-discover");
  await h.ready();
  expect(h.fields["embedding-model"].value).toBe(model);
  expect(h.submitAction.disabled).toBe(false);
  h.submit();
  await h.ready();
  expect(h.saveEmbedding).not.toHaveBeenCalled();
});

describe("embedding choices from direct llama.cpp connection inspection", () => {
  const models = (...ids: string[]) => ({ connection: { models: ids } });
  const chat = "chat";
  const embedding = "embed";
  const provider = "llamacpp";

  async function openLlamaConnection(saved = false) {
    const inspectConnection = vi.fn(async () => models(chat, embedding));
    const h = createGuideHarness({
      loadSetup: async () => ({ setup: {
        ...setupSnapshot, configExists: true, editableConnection: { revision: "draft" },
        existingModel: {
          provider, model: chat, contextWindowTokens: 32768,
          baseUrl: "http://127.0.0.1:8080", executionPolicy: "execution-agent-v1",
        },
      } }),
      inspectConnection,
      loadEmbeddingStatus: async () => ({ status: {
        providers: [{ id: provider, type: provider }, { id: "ollama", type: "ollama" }],
        enabled: saved, ...(saved ? { providerId: provider, model: embedding } : {}),
      } }),
    });
    const inspect = async () => {
      h.click("inspect-model-connection");
      await h.ready();
    };
    const advance = async () => { h.submit(); await h.ready(); };
    await h.open();
    await inspect();
    await advance();
    if (!saved) h.chooseEmbeddingModel(embedding);
    expect(h.fields["embedding-model"].value).toBe(embedding);
    h.click("back");
    return { h, inspect, inspectConnection, advance };
  }

  test.each(["offline", "removed"])("clears a stale llama.cpp catalog pick on reinspection (%s)", async reason => {
    const { h, inspect, inspectConnection, advance } = await openLlamaConnection();
    if (reason === "offline") inspectConnection.mockRejectedValueOnce(new Error("Offline"));
    else inspectConnection.mockResolvedValueOnce(models(chat));
    await inspect();
    await advance();
    expect(inspectConnection).toHaveBeenCalledTimes(2);
    expect(h.fields["embedding-model"].value).toBe("");
    expect(h.submitAction.disabled).toBe(true);
    await advance();
    expect(h.saveEmbedding).not.toHaveBeenCalled();
    h.click("back");
    await inspect();
    await advance();
    expect(h.fields["embedding-model"].value).toBe("");
    h.chooseEmbeddingModel(embedding);
    await advance();
    expect(h.saveEmbedding).toHaveBeenCalledExactlyOnceWith({ providerId: provider, model: embedding });
  });

  test("an inspection superseded by a connection reset cannot discard the current pick", async () => {
    const { h, inspectConnection, advance } = await openLlamaConnection();
    let release!: (result: ReturnType<typeof models>) => void;
    const pending = new Promise<ReturnType<typeof models>>(resolve => { release = resolve; });
    inspectConnection.mockReturnValueOnce(pending);
    h.click("inspect-model-connection");
    expect(inspectConnection).toHaveBeenCalledTimes(2);
    h.inputKey("temporary");
    h.inputKey("");
    release(models(chat));
    await pending;
    await advance();
    expect(h.fields["embedding-model"].value).toBe(embedding);
    expect(h.submitAction.disabled).toBe(false);
  });

  test("rechecking llama.cpp cannot invalidate an independent Ollama embedding", async () => {
    const { h, inspect, inspectConnection, advance } = await openLlamaConnection();
    await advance();
    h.changeEmbeddingProvider("ollama");
    h.click("embedding-discover");
    await h.ready();
    h.chooseEmbeddingModel("embedding-test");
    h.click("back");
    inspectConnection.mockRejectedValueOnce(new Error("Offline"));
    await inspect();
    await advance();
    expect(h.fields["embedding-model"].value).toBe("embedding-test");
    await advance();
    expect(h.saveEmbedding).toHaveBeenCalledExactlyOnceWith({ providerId: "ollama", model: "embedding-test" });
  });

  test.each(["retained", "manual", "saved", "no inspection"])("keeps the embedding across Back (%s)", async reason => {
    const { h, inspect, inspectConnection, advance } = await openLlamaConnection(reason === "saved");
    if (reason === "manual") {
      await advance();
      h.inputEmbeddingModel(embedding);
      h.click("back");
    }
    if (reason !== "retained") inspectConnection.mockResolvedValueOnce(models(chat));
    if (reason !== "no inspection") await inspect();
    await advance();
    expect(h.fields["embedding-model"].value).toBe(embedding);
    expect(h.submitAction.disabled).toBe(false);
    await advance();
    expect(h.saveEmbedding).toHaveBeenCalledTimes(reason === "saved" ? 0 : 1);
  });
});

import { expect, test, vi } from "vitest";
import { createModelWizardHarness } from "./support/model-setup-wizard-harness.js";
import { setupSnapshot } from "./support/runtime-setup-guide-harness.js";
import { createRuntimeSetupGuide, type RuntimeSetupInput, type RuntimeSetupSnapshot } from "../../web-ui/app/components/runtime-setup-guide.js";

const ea = "execution-agent-v1";
const sa = "supervisor-worker-v1";
const local = { id: "llamacpp" as const, label: "llama.cpp", requiresApiKey: false, credentialConfigured: false };
const managedLlamaClient = {
  getManagedLlamaServer: async () => ({ server: { supported: true, phase: "stopped" } }),
  getManagedLlamaStatus: vi.fn(), managedLlamaAction: vi.fn(),
};

async function onboarding(resume?: RuntimeSetupSnapshot["existingModel"]) {
  const { document, root, wizard } = createModelWizardHarness();
  wizard.dispose();
  const saveSetup = vi.fn();
  const container = document.createElement("section");
  root.append(container);
  const guide = createRuntimeSetupGuide({
    container: container as unknown as HTMLElement,
    conversationRegion: document.createElement("section") as unknown as HTMLElement,
    loadSetup: async () => ({ setup: {
      ...setupSnapshot, providers: [local],
      ...(resume ? { existingModel: resume, editableConnection: { revision: "draft" } } : {}),
    } }),
    managedLlamaClient, saveSetup, applySetup: vi.fn(), saveEmbedding: vi.fn(),
    loadEmbeddingStatus: async () => ({ status: { enabled: false, providers: [{ id: "llamacpp", type: "llamacpp" }] } }),
    discoverEmbeddingModels: vi.fn(), loadPlugins: vi.fn(), setPlugin: vi.fn(),
    tablesClient: { supportsTables: () => true, getTableAccess: vi.fn(), setTableAccess: vi.fn(),
      changeTables: vi.fn(), queryTables: vi.fn() },
  });
  const find = (selector: string) => container.querySelector(selector)!;
  const field = (name: string) => find('[data-runtime-setup-field="' + name + '"]');
  const back = () => find('[data-runtime-setup-action="back"]').dispatch("click");
  const submit = () => find("form").dispatch("submit");
  const route = (value: string) => find('[data-runtime-setup-field="execution-policy"][value="' + value + '"]').dispatch("change");
  async function choose(value: string) {
    find('[data-runtime-setup-field="provider"][value="' + value + '"]').dispatch("change");
    submit();
    await vi.waitFor(() => expect(find('[data-managed-llama-field="mode"]').disabled).toBe(false));
  }
  guide.bind();
  guide.render({ status: "setup_required", showGuide: true });
  await vi.waitFor(() => expect(container.textContent).toContain(resume ? "Connection details" : "Connect your first model"));
  await vi.waitFor(() => expect(container.innerHTML).not.toContain('aria-busy="true"'));
  return { guide, container, choose, field, route, back, submit, saveSetup, find };
}

test("Back keeps a new llama.cpp connection unchanged until Thinking is edited", async () => {
  const h = await onboarding();
  h.saveSetup.mockImplementation(async ({ model, baseUrl, contextWindowTokens, supportsThinking, reasoningBudget }: RuntimeSetupInput) => ({
    setup: {
      ...setupSnapshot, providers: [local], configExists: true, editableConnection: { revision: "draft" },
      existingModel: { provider: local.id, model, baseUrl, contextWindowTokens, executionPolicy: ea, supportsThinking, reasoningBudget },
    },
    activation: { status: "restart_required" },
  }));
  const advance = async () => {
    h.submit();
    await vi.waitFor(() => expect(h.field("embedding-model")?.disabled).toBe(false));
  };
  const submitLabel = () => h.find('button[type="submit"]').textContent;
  await h.choose("llamacpp");
  h.route(ea);
  Object.assign(h.field("model-id"), { value: "chat" }).dispatch("input");
  await advance();
  expect(h.saveSetup).toHaveBeenCalledWith(expect.objectContaining({ supportsThinking: false }));
  h.back();
  expect(submitLabel()).toBe("Continue");
  await advance();
  expect(h.saveSetup).toHaveBeenCalledTimes(1);

  h.back();
  Object.assign(h.field("supports-thinking"), { checked: true }).dispatch("input");
  Object.assign(h.field("reasoning-budget-mode"), { value: "tokens" }).dispatch("input");
  Object.assign(h.field("reasoning-budget-tokens"), { value: "0" }).dispatch("input");
  expect(submitLabel()).toBe("Save connection");
  await advance();
  expect(h.saveSetup).toHaveBeenCalledTimes(2);
  expect(h.saveSetup).toHaveBeenLastCalledWith(expect.objectContaining({
    supportsThinking: true, reasoningBudget: { mode: "tokens", tokens: 0 }, connectionRevision: "draft",
  }));
  h.back();
  expect(h.field("reasoning-budget-tokens").value).toBe("0");
  expect(submitLabel()).toBe("Continue");

  Object.assign(h.field("supports-thinking"), { checked: false }).dispatch("input");
  await advance();
  expect(h.saveSetup).toHaveBeenCalledTimes(3);
  expect(h.saveSetup.mock.calls[2][0]).toMatchObject({ supportsThinking: false });
  expect(h.saveSetup.mock.calls[2][0]).not.toHaveProperty("reasoningBudget");
  h.back();
  expect(submitLabel()).toBe("Continue");
  await advance();
  expect(h.saveSetup).toHaveBeenCalledTimes(3);
  h.guide.dispose();
});

test("switching llama.cpp via Provider or the connection dropdown clears the route and the SA Tables grant", async () => {
  const h = await onboarding();
  await h.choose("llamacpp");
  h.route(sa);
  Object.assign(h.field("model-tables"), { checked: true }).dispatch("input");
  h.back();
  h.submit();
  expect(h.field("model-tables").hasAttribute("checked")).toBe(true);
  h.back();
  await h.choose("managed:llamacpp");
  expect(h.container.querySelector('[data-runtime-setup-field="execution-policy"][checked]')).toBeNull();
  h.route(sa);
  expect(h.field("model-tables").hasAttribute("checked")).toBe(false);
  Object.assign(h.field("model-tables"), { checked: true }).dispatch("input");
  const mode = h.find('[data-managed-llama-field="mode"]');
  mode.value = "manual";
  mode.dispatch("change");
  expect(h.find('button[type="submit"]').disabled).toBe(true);
  h.field("model-id").value = "new-model";
  h.field("model-id").dispatch("input");
  h.submit();
  expect(h.saveSetup).not.toHaveBeenCalled();
  h.route(sa);
  h.submit();
  expect(h.saveSetup).toHaveBeenCalledWith(expect.objectContaining({ model: "new-model", executionPolicy: sa }));
  expect(h.saveSetup.mock.calls[0][0]).not.toHaveProperty("tablesAccess", "enabled");
  h.guide.dispose();
});

test("resuming an implicit route keeps it until switching server and preserves explicit denial", async () => {
  const h = await onboarding({ provider: "llamacpp", model: "old", effectiveExecutionPolicy: ea, tablesAccess: "disabled" });
  expect(h.find('[data-runtime-setup-field="execution-policy"][checked]').value).toBe(ea);
  h.back();
  await h.choose("managed:llamacpp");
  expect(h.container.querySelector('[data-runtime-setup-field="execution-policy"][checked]')).toBeNull();
  h.route(ea);
  expect(h.field("model-tables").hasAttribute("checked")).toBe(false);
  h.guide.dispose();
});

test.each([false, true])("after switching servers, the EA checkbox and saved Tables choice agree (recheck: %s)", async (recheck) => {
  const h = await onboarding({
    provider: "llamacpp", model: "original", executionPolicy: ea, effectiveExecutionPolicy: ea, tablesAccess: "disabled",
  });
  // An unsaved change for the old connection must not override the saved denial on another one.
  Object.assign(h.field("model-tables"), { checked: true }).dispatch("input");
  const mode = () => h.find('[data-managed-llama-field="mode"]');
  Object.assign(mode(), { value: "managed" }).dispatch("change");
  await vi.waitFor(() => expect(mode().disabled).toBe(false));
  Object.assign(mode(), { value: "manual" }).dispatch("change");
  h.route(ea);
  expect(h.field("model-tables").hasAttribute("checked")).toBe(false);
  if (recheck) Object.assign(h.field("model-tables"), { checked: true }).dispatch("input");
  Object.assign(h.field("model-id"), { value: "replacement" }).dispatch("input");
  h.submit();
  expect(h.saveSetup).toHaveBeenCalledWith(expect.objectContaining({
    model: "replacement", executionPolicy: ea, tablesAccess: recheck ? "default" : "disabled",
  }));
  h.guide.dispose();
});

test("switching mode in Add Model requires a new EA or SA decision", async () => {
  const h = createModelWizardHarness({ managedLlamaClient });
  await h.wizard.open();
  h.choose("managed:llamacpp");
  h.click("next");
  const mode = () => h.dialog.querySelector('[data-managed-llama-field="mode"]')!;
  await vi.waitFor(() => expect(mode().disabled).toBe(false));
  h.chooseRoute(ea);
  mode().value = "manual";
  mode().dispatch("change");
  h.input("model-id", "chat");
  expect(h.dialog.querySelector('[data-model-action="next"]')!.disabled).toBe(true);
  h.click("next");
  expect(h.dialog.querySelector("[data-model-review]")!.hidden).toBe(true);
  h.chooseRoute(sa);
  h.click("next");
  expect(h.dialog.querySelector("[data-model-review]")!.textContent).toContain("SA · Supervisor Agent");
  h.wizard.dispose();
});

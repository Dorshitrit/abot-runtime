import { vi } from "vitest";
import type { RequestExecutionPolicyId } from "../../../shared/request-execution-policy.js";
import {
  createModelSetupWizard,
  type ModelSetupWizardDependencies,
} from "../../../web-ui/app/components/model-setup/wizard.js";
import { FakeElement, type FakeDocument } from "./fake-element.js";

export type { FakeElement } from "./fake-element.js";

export const modelSetupCatalog = {
  providers: [
    {
      id: "local",
      type: "ollama",
      label: "Local Ollama",
      requiresApiKey: false,
      credentialConfigured: false,
    },
    {
      id: "cloud",
      type: "openai",
      label: "Cloud OpenAI",
      requiresApiKey: true,
      credentialConfigured: true,
    },
  ],
  profileIds: ["existing-model"],
  defaultContextWindowTokens: 32768,
};

export function createModelWizardHarness(
  overrides: Partial<ModelSetupWizardDependencies> = {},
) {
  const document = {} as FakeDocument;
  document.createElement = (tag) => new FakeElement(tag, document);
  document.documentElement = document.createElement("html");
  document.body = document.createElement("body");
  document.documentElement.append(document.body);
  document.activeElement = document.body;
  const root = document.createElement("section");
  document.body.append(root);
  let locked = false;
  const requests: any[] = [];
  const loadSetup = vi.fn(async () => structuredClone(modelSetupCatalog));
  const saveModel = vi.fn(async (input: any) => {
    requests.push({ ...input });
    return {
      model: {
        profileId: input.profileId,
        providerId: input.providerId || input.newProvider.id,
        provider:
          input.newProvider?.type ||
          modelSetupCatalog.providers.find(
            (provider) => provider.id === input.providerId,
          )?.type ||
          "ollama",
        model: input.model,
      },
      restartRequired: true,
    };
  });
  const applySetup = vi.fn(async () => ({
    activation: { status: "ready" as const },
  }));
  const beginRuntimeMutation = vi.fn(() => {
    if (locked) return false;
    locked = true;
    return true;
  });
  const endRuntimeMutation = vi.fn(() => {
    locked = false;
  });
  const onSaved = vi.fn();
  const onComplete = vi.fn(async () => true);
  const onClosed = vi.fn();
  const wizard = createModelSetupWizard({
    root: root as unknown as HTMLElement,
    loadSetup,
    saveModel,
    applySetup,
    beginRuntimeMutation,
    endRuntimeMutation,
    onSaved,
    onComplete,
    onClosed,
    ...overrides,
  });
  const dialog = root.querySelector("dialog")!;
  const field = (id: string) =>
    dialog.querySelector(`[data-runtime-setup-field="${id}"]`);
  function input(id: string, value: string) {
    const element = field(id)!;
    element.value = value;
    element.dispatch("input");
  }
  function choose(value: string) {
    const element = dialog
      .querySelectorAll('[data-runtime-setup-field="provider"]')
      .find((entry) => entry.value === value)!;
    element.dispatch("change");
  }
  function chooseRoute(value: RequestExecutionPolicyId) {
    dialog
      .querySelector(`[data-runtime-setup-field="execution-policy"][value="${value}"]`)!
      .dispatch("change");
  }
  function click(action: string) {
    dialog.querySelector(`[data-model-action="${action}"]`)?.dispatch("click");
  }
  async function settled() {
    await vi.waitFor(() => {
      if (wizard.isBusy()) throw new Error("Busy");
    });
  }
  return {
    wizard,
    dialog,
    document,
    root,
    field,
    input,
    choose,
    chooseRoute,
    click,
    settled,
    requests,
    dependencies: {
      loadSetup,
      saveModel,
      applySetup,
      beginRuntimeMutation,
      endRuntimeMutation,
      onSaved,
      onComplete,
      onClosed,
    },
    isLocked: () => locked,
  };
}

import { expect, test } from "vitest";
import { createModelWizardHarness } from "./support/model-setup-wizard-harness.js";
import { createGuideHarness, setupSnapshot } from "./support/runtime-setup-guide-harness.js";

const routeField = '[data-runtime-setup-field="execution-policy"]';
const ea = "execution-agent-v1";
const supervisor = "supervisor-worker-v1";
const withLlama = {
  ...setupSnapshot,
  providers: [
    ...setupSnapshot.providers,
    { id: "llamacpp" as const, label: "llama.cpp", requiresApiKey: false, credentialConfigured: false },
  ],
};

test("Add Model requires an inline route even with valid model details and retains it on Back", async () => {
  const h = createModelWizardHarness();
  await h.wizard.open({ providerId: "local" });
  const next = () => h.dialog.querySelector('[data-model-action="next"]')!;
  const form = h.dialog.querySelector("[data-model-form]")!;
  expect(h.field("model-id")?.isBlocked()).toBe(false);
  expect(form.textContent).toContain("Execution route");
  expect(form.textContent).toContain("strong local and cloud models");
  expect(form.textContent).toContain("less capable local models");
  expect(h.dialog.querySelector("[data-wizard-progress]")?.textContent).not.toContain("Route");
  const routes = form.querySelectorAll(routeField);
  expect(routes.map((item) => item.value)).toEqual([ea, supervisor]);
  expect(routes.every((item) => !item.isBlocked() && !item.hasAttribute("checked"))).toBe(true);
  h.input("model-id", "local-model");
  expect(next().disabled).toBe(true);
  form.dispatch("submit");
  expect(form.hidden).toBe(false);
  expect(h.dialog.querySelector("[data-model-review]")?.hidden).toBe(true);
  expect(h.dependencies.saveModel).not.toHaveBeenCalled();

  h.chooseRoute(ea);
  expect(next().disabled).toBe(false);
  h.click("back");
  expect(h.field("provider")?.isBlocked()).toBe(false);
  h.click("next");
  expect(h.field("model-id")?.value).toBe("local-model");
  expect(next().disabled).toBe(false);
  h.click("next");
  expect(h.dialog.querySelector("[data-model-review]")?.textContent).toContain("EA · Execution Agent");
  h.click("back");
  h.chooseRoute(supervisor);
  h.click("next");
  expect(h.dialog.querySelector("[data-model-review]")?.textContent).toContain("SA · Supervisor Agent");
  h.click("finish");
  await h.settled();
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toMatchObject({ providerId: "local", model: "local-model", executionPolicy: supervisor });
});

test("changing local connection requires a fresh choice and hosted connections skip the route", async () => {
  const h = createModelWizardHarness();
  await h.wizard.open();
  h.choose("new:ollama");
  h.click("next");
  h.chooseRoute(ea);
  h.click("back");
  h.choose("new:llamacpp");
  h.click("next");
  expect(h.dialog.querySelectorAll(routeField)).toHaveLength(2);
  expect(h.dialog.querySelector(routeField + "[checked]")).toBeNull();
  expect(h.dialog.querySelector('[data-model-action="next"]')?.disabled).toBe(true);
  h.click("back");
  h.choose("existing:cloud");
  h.click("next");
  expect(h.field("execution-policy")).toBeNull();
  expect(h.dialog.querySelector("[data-model-form]")?.hidden).toBe(false);
});

test("Add Model keeps typed details and an optional llama.cpp key when changing routes", async () => {
  const h = createModelWizardHarness();
  await h.wizard.open({ providerList: "new" });
  h.choose("new:llamacpp");
  h.click("next");
  h.input("model-id", "manual-model");
  h.input("context-window", "65536");
  h.input("llamacpp-base-url", "http://model-server:8080");
  h.input("api-key", "fixture-key");
  h.chooseRoute(supervisor);
  h.chooseRoute(ea);
  expect(h.field("api-key")?.value).toBe("fixture-key");
  expect(h.field("context-window")?.value).toBe("65536");
  expect(h.field("model-id")?.value).toBe("manual-model");
  h.click("next");
  expect(h.dialog.innerHTML).not.toContain("fixture-key");
  h.click("finish");
  await h.settled();
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toMatchObject({
    model: "manual-model", contextWindowTokens: 65536, executionPolicy: ea,
    apiKey: "fixture-key", newProvider: { baseUrl: "http://model-server:8080", useApiKey: true },
  });
});

test("onboarding blocks empty route submissions, keeps the choice on Back, and reviews the saved route", async () => {
  const h = createGuideHarness();
  await h.open();
  h.changeProvider("ollama");
  h.submit();
  expect(h.container.innerHTML).toContain("Connection details");
  expect(h.container.innerHTML).toContain('data-runtime-setup-field="model-id"');
  expect(h.container.innerHTML).toContain("<legend>Execution route</legend>");
  expect(h.container.innerHTML).toContain("strong local and cloud models");
  expect(h.container.innerHTML).toContain("less capable local models");
  expect(h.container.innerHTML).not.toContain(">Route</span>");
  expect(h.container.innerHTML).toContain('value="execution-agent-v1"');
  expect(h.container.innerHTML).toContain('value="supervisor-worker-v1"');
  expect(h.container.innerHTML).not.toMatch(/<input\b[^>]*data-runtime-setup-field="execution-policy"[^>]*\schecked\b/);
  h.inputModel("local-model");
  expect(h.submitAction.disabled).toBe(true);
  h.submit();
  expect(h.container.innerHTML).toContain("Connection details");
  expect(h.saveSetup).not.toHaveBeenCalled();

  h.chooseRoute(ea);
  expect(h.submitAction.disabled).toBe(false);
  h.click("back");
  expect(h.container.innerHTML).toContain('data-runtime-setup-field="provider"');
  h.submit();
  expect(h.container.innerHTML).toContain('value="execution-agent-v1" checked');
  expect(h.fields["model-id"].value).toBe("local-model");
  h.chooseRoute(supervisor);
  h.submit();
  await h.ready();
  expect(h.submissions).toHaveLength(1);
  expect(h.submissions[0]).toMatchObject({ provider: "ollama", model: "local-model", executionPolicy: supervisor });
  expect(h.container.innerHTML).toContain("Set up long-term memory");
  expect(h.container.innerHTML).not.toContain('data-runtime-setup-field="execution-policy"');
  await h.skipToReview();
  expect(h.container.innerHTML).toContain("SA · Supervisor Agent");
});

test("onboarding clears a previous provider's route and preserves a typed llama.cpp key on route changes", async () => {
  const h = createGuideHarness({ loadSetup: async () => ({ setup: withLlama }) });
  await h.open();
  h.changeProvider("ollama");
  h.submit();
  h.chooseRoute(ea);
  h.click("back");
  h.changeProvider("llamacpp");
  h.submit();
  expect(h.submitAction.disabled).toBe(true);
  expect(h.container.innerHTML).not.toMatch(/<input\b[^>]*data-runtime-setup-field="execution-policy"[^>]*\schecked\b/);
  h.inputModel("manual-model");
  h.inputContextWindow("65536");
  h.inputKey("fixture-key");
  h.chooseRoute(ea);
  h.chooseRoute(supervisor);
  expect(h.fields["api-key"].value).toBe("fixture-key");
  expect(h.fields["model-id"].value).toBe("manual-model");
  expect(h.fields["context-window"].value).toBe("65536");
  expect(h.container.innerHTML).not.toContain("fixture-key");
  h.submit();
  await h.ready();
  expect(h.submissions).toHaveLength(1);
  expect(h.submissions[0]).toMatchObject({
    provider: "llamacpp", model: "manual-model", executionPolicy: supervisor,
    apiKey: "fixture-key", contextWindowTokens: 65536,
  });
});

test("an editable local setup resumes at connection and saves a route-only change", async () => {
  const setup = {
    ...setupSnapshot,
    configExists: true,
    editableConnection: { revision: "saved-draft" },
    existingModel: {
      provider: "ollama" as const,
      model: "local-model",
      executionPolicy: "supervisor-worker-v1" as const,
      contextWindowTokens: 32768,
      baseUrl: "http://127.0.0.1:11434",
    },
  };
  const h = createGuideHarness({ loadSetup: async () => ({ setup }) });
  await h.open();
  expect(h.container.innerHTML).toContain("Connection details");
  expect(h.container.innerHTML).toContain('value="supervisor-worker-v1" checked');
  h.chooseRoute(ea);
  h.submit();
  await h.ready();
  expect(h.submissions).toHaveLength(1);
  expect(h.submissions[0]).toMatchObject({ model: "local-model", connectionRevision: "saved-draft", executionPolicy: ea });
});

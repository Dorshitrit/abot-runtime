import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser module has no declaration surface.
import { createConfigWorkspace } from "../../web-ui/app/components/config-workspace.js";
// @ts-expect-error Browser module has no declaration surface.
import { createConfigWorkspaceModel } from "../../web-ui/app/components/config-workspace/config-model.js";
// @ts-expect-error Browser module has no declaration surface.
import { createModelParameterEdits } from "../../web-ui/app/components/config-workspace/model-parameter-edits.js";
// @ts-expect-error Browser module has no declaration surface.
import { modelParameterPreviewCandidate } from "../../web-ui/app/components/config-workspace/model-parameter-preview.js";
// @ts-expect-error Browser module has no declaration surface.
import { modelParameterPresentation, renderModelParameters } from "../../web-ui/app/components/config-workspace/model-parameters.js";
import { renderReasoningEffort } from "../../web-ui/app/components/config-workspace/reasoning-budget.js";
import { configReasoningHarness } from "./support/config-reasoning-consistency-harness.js";

const generation = ["generation"];
const step = ["calibration", "response", "generation"];

function scope(reasoningMode: string | undefined, values: string[], extra = {}) {
  const supported = reasoningMode !== "unsupported";
  return { parameters: [{
    key: "reasoning_effort", label: "Reasoning effort", type: "enum", group: "reasoning",
    reasoningMode, supported, modelSupport: supported ? "supported" : "unsupported",
    values, legacyKeys: ["reasoningEffort"], description: "Effort", source: "configuration", warnings: [], ...extra,
  }], warnings: [] };
}

function dashboard(provider = "local", crossTarget = true) {
  const model = (id: string, provider: string) => ({
    kind: "model", id, path: id, config: { provider, model: id, supportsThinking: true,
      generation: { reasoningEffort: "high", reasoningBudget: { mode: "tokens", tokens: 256 } } as Record<string, unknown>,
      calibration: id === "selected" && crossTarget
        ? { response: { profileId: "target", generation: { reasoningBudgetByMode: { fast: 0 } } } } : {},
    },
  });
  const providers = { local: { type: "llamacpp", baseUrl: "http://localhost:8080", apiKeyEnv: "PRIVATE" }, hosted: { type: "openai" } };
  const models = [model("selected", provider), model("target", "local"), model("cloud", "hosted")];
  return { files: { runtime: { kind: "runtime", id: "runtime", config: { models: { providers } } }, models },
    modelParameters: { selected: {
      model: scope("toggle", ["none", "medium"], { explicit: true, configuredValue: "high" }),
      calibration: { response: scope("levels", ["low", "high"]) },
    } } };
}

function editor() {
  const model = createConfigWorkspaceModel();
  const data = dashboard();
  const file = data.files.models[0]!;
  Object.assign(model.state, { configDashboard: data, selectedConfigModelId: file.id });
  model.captureBaselines();
  const edits = createModelParameterEdits({ ...model, refreshPreview: vi.fn(), renderConfigDashboard: vi.fn(),
    mutateConfigFile: (_kind: string, _id: string, mutate: (config: unknown) => void) => mutate(file.config) });
  function edit(path: string[], value: string, action = "value") {
    edits.handle({ value, dataset: { configAction: `model-parameter-${action}`, id: file.id,
      generationPath: JSON.stringify(path), parameterKey: "reasoning_effort" } });
  }
  const render = (path: string[]) => renderModelParameters(file, path, modelParameterPresentation(model.state, file, path));
  return { data, file, state: model.state, edit, render };
}

describe("template-aware reasoning settings", () => {
  test("shows an older positive effort as On without rewriting it and preserves the independent budget", () => {
    const { file, render, edit } = editor();
    const markup = render(generation);
    expect(markup).toContain('aria-label="Thinking value"');
    expect(markup).toContain('value="medium" selected>On</option>');
    expect(markup).toContain(">Off</option>");
    expect(markup).not.toMatch(/>(minimal|low|medium|high|xhigh)<\/option>/);
    expect(file.config.generation.reasoningEffort).toBe("high");
    edit(generation, "none");
    expect(render(generation)).toContain('value="none" selected>Off</option>');
    expect(file.config.generation).toEqual({ parameters: { reasoning_effort: { mode: "value", value: "none" } },
      reasoningBudget: { mode: "tokens", tokens: 256 } });
    edit(generation, "medium");
    expect(file.config.generation.parameters).toEqual({ reasoning_effort: { mode: "value", value: "medium" } });
    edit(generation, "inherit", "mode");
    expect(file.config.generation.parameters).toEqual({ reasoning_effort: { mode: "inherit" } });
    edit(generation, "");
    expect(file.config.generation.parameters).toEqual({ reasoning_effort: { mode: "omit" } });
  });

  test("calibration uses its target's exact levels and writes only that step", () => {
    const { file, render, edit } = editor();
    const markup = render(step);
    expect(markup).toContain('value="low"');
    expect(markup).toContain('value="high"');
    expect(markup).not.toMatch(/value="(?:none|medium|minimal|xhigh)"/);
    edit(step, "low");
    expect(file.config.calibration.response?.generation).toEqual({ reasoningBudgetByMode: { fast: 0 },
      parameters: { reasoning_effort: { mode: "value", value: "low" } } });
    expect(file.config.generation.reasoningEffort).toBe("high");
    expect(render(generation)).toContain('value="medium" selected>On</option>');
  });

  test("shows unverified settings and unsupported saved values safely without offering fake choices", () => {
    const { file } = editor();
    const saved = { control: { mode: "value", value: "<unsafe>" } };
    const unknown = renderModelParameters(file, generation, scope("unknown", [], saved));
    expect(unknown).toContain("Reasoning options are unverified");
    expect(unknown).toContain("Saved: &lt;unsafe&gt;");
    expect(unknown).toContain(">Inherit<");
    expect(unknown).toContain(">Not sent<");
    expect(unknown).not.toMatch(/model-parameter-value|>Custom<|<unsafe>/);
    const unsupported = renderModelParameters(file, generation, scope("unsupported", [], saved));
    expect(unsupported).toContain("Saved reasoning effort: &lt;unsafe&gt;");
    expect(unsupported).not.toContain("data-parameter-key");
    expect(renderModelParameters(file, generation, scope("unsupported", []))).not.toContain("Reasoning effort");
  });

  test("shows profile fallback notes outside the disclosure and keeps mismatched settings disabled", () => {
    const { file } = editor();
    const metadata = scope("levels", ["low"], { note: "Levels come from the model profile.", explicit: true, configuredValue: "high" });
    const markup = renderModelParameters(file, generation, metadata);
    expect(markup).toMatch(/<\/details>[\s\S]*<small[^>]*>Levels come from the model profile\./);
    expect(markup).toContain('value="high" selected disabled>Saved: high');
    expect(markup).toContain(">low</option>");
    const toggle = renderModelParameters(file, generation, scope("toggle", ["low"], { explicit: true, configuredValue: "none" }));
    expect(toggle).toContain('value="none" selected disabled>Saved: Off');
    expect(toggle).toContain('value="low" >On</option>');
    const hosted = renderModelParameters(file, generation, scope(undefined, ["minimal", "medium", "xhigh"]));
    expect(hosted).toContain(">medium</option>");
    expect(hosted).toContain(">xhigh</option>");
    expect(hosted).not.toContain(">On</option>");
  });

  test("legacy fallback follows the calibration provider without guessing llama.cpp levels", () => {
    const data = dashboard("hosted");
    const [owner, target] = data.files.models;
    const renderInput = vi.fn(() => "provider options");
    expect(renderReasoningEffort(owner!, step, renderInput, data)).toContain("Reasoning options are unverified");
    target!.config.supportsThinking = false;
    expect(renderReasoningEffort(owner!, step, renderInput, data)).toBe("");
    target!.config.provider = "hosted";
    expect(renderReasoningEffort(owner!, step, renderInput, data)).toContain("provider options");
    expect(renderInput).toHaveBeenCalledOnce();
    const local = configReasoningHarness({ effort: "high", calibration: { response: { profileId: "target" } } });
    expect(local.render()).not.toMatch(/value="(?:none|minimal|low|medium|xhigh)"/);
    expect(local.render()).toContain("Saved: high");
    expect(local.render()).toContain("Reasoning options are unverified");
  });

  test("flags unsaved connection changes without exposing addresses or credentials", () => {
    const { data, state } = editor();
    const local = data.files.runtime.config.models.providers.local;
    expect(modelParameterPreviewCandidate(state).providers.local).toEqual({ type: "llamacpp" });
    local.baseUrl = "http://example.test:9999";
    const candidate = modelParameterPreviewCandidate(state);
    expect(candidate.providers.local).toEqual({ type: "llamacpp", connectionChanged: true });
    expect(JSON.stringify(candidate)).not.toMatch(/example\.test|PRIVATE/);
    local.baseUrl = "http://localhost:8080";
    local.apiKeyEnv = "CHANGED";
    expect(modelParameterPreviewCandidate(state).providers.local).toEqual({ type: "llamacpp", connectionChanged: true });
  });
});

function workspaceHarness(provider = "local", crossTarget = false) {
  const element = () => ({ innerHTML: "", setAttribute: vi.fn(), querySelectorAll: () => [], querySelector: () => null });
  const previewParameters = vi.fn(async (_candidate: { modelId: string }) => ({
    presentation: { model: scope("toggle", ["none", "medium"]), calibration: {} },
  }));
  const workspace = createConfigWorkspace({
    dom: { configDashboard: element(), refreshConfigButton: element(), configStatus: element() }, eventTarget: {},
    memoryManagement: { load: vi.fn() }, memorySetup: { load: vi.fn() },
    loadDashboard: async () => ({ dashboard: dashboard(provider, crossTarget) }), previewParameters,
  });
  return { workspace, previewParameters };
}

test("only a visible Models page previews the initial local selection, once per dashboard", async () => {
  const { workspace, previewParameters } = workspaceHarness();
  expect(await workspace.load()).toBe(true);
  workspace.setWorkspace("plugins");
  expect(previewParameters).not.toHaveBeenCalled();
  workspace.setWorkspace("models");
  workspace.activateCategory("models");
  workspace.selectModel("selected");
  await Promise.resolve();
  expect(previewParameters).toHaveBeenCalledTimes(1);
  workspace.selectModel("target");
  workspace.selectModel("target");
  await Promise.resolve();
  expect(previewParameters.mock.calls.map(([request]) => request.modelId)).toEqual(["selected", "target"]);
  workspace.setWorkspace("home");
  expect(await workspace.load()).toBe(true);
  expect(previewParameters).toHaveBeenCalledTimes(2);
});

test.each([true, false])("an active hosted model requests discovery only for a local step target (%s)", async (crossTarget) => {
  const { workspace, previewParameters } = workspaceHarness("hosted", crossTarget);
  workspace.setWorkspace("models");
  expect(await workspace.load()).toBe(true);
  expect(previewParameters).toHaveBeenCalledTimes(crossTarget ? 1 : 0);
});

test("a direct jump checks only its destination and skips an inactive editor", async () => {
  const { workspace, previewParameters } = workspaceHarness();
  expect(await workspace.load()).toBe(true);
  workspace.setWorkspace("models");
  workspace.selectModel("target");
  await Promise.resolve();
  expect(previewParameters.mock.calls.map(([request]) => request.modelId)).toEqual(["target"]);
  workspace.selectModel("selected");
  workspace.setWorkspace("home");
  await Promise.resolve();
  expect(previewParameters).toHaveBeenCalledTimes(1);
});

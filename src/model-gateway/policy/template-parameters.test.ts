import { expect, test } from "vitest";
import type { ModelParameterProfileCatalog } from "../../shared/model-parameters.js";
import { resolveModelParameterPresentation } from "./model-parameter-resolution.js";

const toggle = { kind: "toggle", levels: [], canDisableThinking: true } as const;
const graded = { kind: "levels", levels: ["low", "medium"], canDisableThinking: false } as const;
const catalog: ModelParameterProfileCatalog = { schemaVersion: 1, revision: "fixture", diagnostics: [], profiles: [{
  schemaVersion: 1, id: "configured", match: [{ kind: "exact", pattern: "shared" }],
  defaults: { reasoning_effort: "high", temperature: 0.7 },
  reasoning: { efforts: ["none", "medium", "high"], canDisableThinking: true },
}] };

test.each(["ollama", "openai", "anthropic", "openai-chatgpt"])("unrelated %s controls ignore all llama template data", provider => {
  const input = { provider, model: "shared", supportsThinking: true, catalog };
  const original = resolveModelParameterPresentation(input);
  for (const templateReasoning of [toggle, graded]) {
    expect(resolveModelParameterPresentation({ ...input, templateReasoning })).toStrictEqual(original);
  }
});

test("template and model restrictions agree on choices, profile defaults and manual recommendations", () => {
  const input = { provider: "llamacpp", model: "shared", supportsThinking: true, catalog };
  const effort = (templateReasoning?: typeof toggle | typeof graded) =>
    resolveModelParameterPresentation({ ...input, templateReasoning }).parameters.find(field => field.key === "reasoning_effort")!;
  expect(effort()).toMatchObject({ reasoningMode: "levels", values: ["none", "medium", "high"], recommended: "high" });
  expect(effort().note).toContain("model profile");
  expect(effort(toggle)).toMatchObject({ reasoningMode: "toggle", values: ["none", "medium"], recommended: "medium" });
  expect(effort(graded)).toMatchObject({ reasoningMode: "levels", values: ["medium"] });
  expect(effort(graded).recommended).toBeUndefined();
});

test("detection alone does not opt a disabled profile into sending reasoning", () => {
  const fields = resolveModelParameterPresentation({ provider: "llamacpp", model: "model", supportsThinking: false,
    templateReasoning: toggle }).parameters.filter(field => field.key === "reasoning_effort" || field.key === "thinking_budget");
  expect(fields).toHaveLength(2);
  expect(fields.every(field => !field.supported)).toBe(true);
});

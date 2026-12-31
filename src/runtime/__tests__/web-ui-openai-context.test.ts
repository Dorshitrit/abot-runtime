import { expect, test } from "vitest";
import { buildModelConfig } from "../../../scripts/runtime-setup-files.js";
import { createGuideHarness } from "./support/runtime-setup-guide-harness.js";
import { createModelWizardHarness } from "./support/model-setup-wizard-harness.js";

test.each([
  ["gpt-6-luna", 256_000],
  ["future-model", 256_000],
  ["gpt-4o", 128_000],
  ["gpt-4o-mini-2024-07-18", 128_000],
  ["o3", 200_000],
  ["gpt-4.1", 256_000],
  ["constructor", 256_000],
] as const)("OpenAI %s suggests the same window in scripts, onboarding and an existing connection", async (model, expected) => {
  const template = { contextWindowTokens: 32768 };
  expect(buildModelConfig(template, "openai", model).contextWindowTokens).toBe(expected);
  expect(buildModelConfig(template, "openai", model, 48_000).contextWindowTokens).toBe(48_000);
  expect(buildModelConfig(template, "openai-chatgpt", model).contextWindowTokens).toBe(32768);
  const ob = createGuideHarness();
  await ob.open();
  ob.changeProvider("openai");
  ob.submit();
  ob.inputKey("synthetic-key");
  ob.inputModel(model);
  expect(ob.fields["context-window"].value).toBe(String(expected));
  ob.submit();
  await ob.ready();
  expect(ob.submissions[0]).toMatchObject({ contextWindowTokens: expected, model });
  const h = createModelWizardHarness();
  await h.wizard.open({ providerId: "cloud" });
  h.input("model-id", model);
  expect(h.field("context-window")?.value).toBe(String(expected));
  h.click("next");
  h.click("finish");
  await h.settled();
  expect(h.requests[0]).toMatchObject({ contextWindowTokens: expected, model });
});

test("new OpenAI connection updates the suggestion until the operator edits it", async () => {
  const h = createModelWizardHarness();
  await h.wizard.open({ providerList: "new" });
  h.choose("new:openai");
  h.click("next");
  expect(h.field("context-window")?.value).toBe("256000");
  h.input("model-id", "gpt-4o");
  expect(h.field("context-window")?.value).toBe("128000");
  h.input("model-id", "gpt-6-luna");
  expect(h.field("context-window")?.value).toBe("256000");
  h.input("model-id", "o3");
  h.input("context-window", "200000");
  h.input("model-id", "gpt-6-luna");
  expect(h.field("context-window")?.value).toBe("200000");
  h.input("api-key", "synthetic-key");
  h.click("next");
  h.click("finish");
  await h.settled();
  expect(h.requests[0]).toMatchObject({ contextWindowTokens: 200_000 });
});

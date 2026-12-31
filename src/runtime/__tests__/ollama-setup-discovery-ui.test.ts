import { expect, test, vi } from "vitest";
import { createModelWizardHarness } from "./support/model-setup-wizard-harness.js";

test("Ollama setup discovers IDs on demand and offers them without saving or choosing a model", async () => {
  const inspectConnection = vi.fn(async () => ({ connection: { models: ["qwen:3b", "gemma:latest"] } }));
  const harness = createModelWizardHarness({ inspectConnection });
  await harness.wizard.open({ providerId: "local" });
  harness.chooseRoute("execution-agent-v1");
  expect(harness.dialog.innerHTML).toContain("Discover models");
  harness.input("model-id", "typed-model");
  harness.click("inspect-model-connection");
  const choices = () => harness.dialog.querySelectorAll('[data-runtime-setup-field="chat-choice"]');
  await vi.waitFor(() => expect(choices().map(row => row.value)).toEqual(["qwen:3b", "gemma:latest"]));
  expect(choices().every(row => row.type === "radio" && !row.hasAttribute("checked"))).toBe(true);
  expect(inspectConnection).toHaveBeenCalledWith({ providerId: "local" });
  expect(harness.field("model-id")?.value).toBe("typed-model");
  expect(harness.field("model-id")?.hasAttribute("list")).toBe(false);
  expect(harness.dialog.querySelector("[data-connection-models]")).toBeNull();
  expect(harness.requests).toEqual([]);
  harness.wizard.dispose();
});

test("new Ollama connection inspection sends the selected provider and invalidates choices on address edits", async () => {
  const inspectConnection = vi.fn(async () => ({ connection: { models: ["qwen:3b"] } }));
  const harness = createModelWizardHarness({ inspectConnection });
  await harness.wizard.open();
  harness.choose("new:ollama");
  harness.click("next");
  harness.chooseRoute("execution-agent-v1");
  harness.input("ollama-base-url", "http://fixture.invalid:11434");
  harness.click("inspect-model-connection");
  await vi.waitFor(() => expect(harness.field("chat-choice")?.value).toBe("qwen:3b"));
  Object.assign(harness.field("chat-choice")!, { checked: true }).dispatch("input");
  expect(harness.field("model-id")?.value).toBe("qwen:3b");
  expect(inspectConnection).toHaveBeenCalledWith({ provider: "ollama", baseUrl: "http://fixture.invalid:11434" });
  harness.input("ollama-base-url", "http://other.invalid:11434");
  expect(harness.field("chat-choice")).toBeNull();
  expect(harness.field("model-id")?.value).toBe("");
  expect(harness.field("profile-id")?.value).toBe("");
  expect(harness.field("model-id")?.hasAttribute("list")).toBe(false);
  expect(harness.dialog.querySelector("[data-connection-models]")).toBeNull();
  harness.wizard.dispose();
});

import { expect, test, vi } from "vitest";
import { createModelWizardHarness } from "./support/model-setup-wizard-harness.js";

const inspectConnection = async () => ({
  connection: { models: ["first", "second", "second"] },
});

test.each(["ollama", "llamacpp"])("%s discovery needs an explicit selection and saves that model", async provider => {
  const h = createModelWizardHarness({ inspectConnection });
  await h.wizard.open();
  h.choose("new:" + provider);
  h.click("next");
  h.chooseRoute("execution-agent-v1");
  h.click("inspect-model-connection");
  const rows = () => h.dialog.querySelectorAll('[data-runtime-setup-field="chat-choice"]');
  await vi.waitFor(() => expect(rows()).toHaveLength(2));
  expect(h.field("model-id")?.value).toBe("");
  expect(rows().some(row => row.hasAttribute("checked"))).toBe(false);
  expect(h.field("model-id")?.hasAttribute("list")).toBe(false);
  expect(h.dialog.querySelector("datalist")).toBeNull();
  const second = rows()[1]!;
  Object.assign(second, { checked: true });
  second.dispatch("input");
  expect(h.field("model-id")?.value).toBe("second");
  expect(h.requests).toHaveLength(0);
  h.click("next");
  h.click("finish");
  await h.settled();
  expect(h.requests).toMatchObject([{ model: "second", newProvider: { type: provider } }]);
  h.wizard.dispose();
});

test("changing server clears the typed key, picked model and suggested profile", async () => {
  const h = createModelWizardHarness({ inspectConnection });
  await h.wizard.open();
  h.choose("new:llamacpp");
  h.click("next");
  h.chooseRoute("execution-agent-v1");
  h.input("api-key", "fixture-only");
  h.click("inspect-model-connection");
  await vi.waitFor(() => expect(h.field("chat-choice")).toBeTruthy());
  Object.assign(h.field("chat-choice")!, { checked: true }).dispatch("input");
  expect(h.field("model-id")?.value).toBe("first");
  expect(h.field("api-key")?.value).toBe("fixture-only");
  h.input("llamacpp-base-url", "http://other.invalid:8080");
  for (const name of ["api-key", "model-id", "profile-id"]) expect(h.field(name)?.value).toBe("");
  expect(h.field("chat-choice")).toBeNull();
  h.wizard.dispose();
});

test("a new server keeps manual entry, invalidates a previous server and never renders model IDs as markup", async () => {
  const h = createModelWizardHarness({
    inspectConnection: async () => ({ connection: { models: ["gemma", 'bad"><img src="x">'] } }),
  });
  await h.wizard.open();
  h.choose("new:ollama");
  h.click("next");
  h.chooseRoute("execution-agent-v1");
  h.click("inspect-model-connection");
  const row = () => h.dialog.querySelector('[data-runtime-setup-field="chat-choice"]');
  await vi.waitFor(() => expect(row()).toBeTruthy());
  expect(h.dialog.querySelector("[data-chat-catalog]")?.querySelector("img")).toBeNull();
  Object.assign(row()!, { checked: true });
  row()!.dispatch("input");
  expect(h.dialog.querySelector('[data-runtime-setup-field="model-id"]')?.value).toBe("gemma");
  h.input("model-id", "manual");
  expect(row()).toMatchObject({ checked: false });
  h.input("ollama-base-url", "http://second.invalid:11434");
  expect(row()).toBeNull();
  h.click("next");
  h.click("finish");
  await h.settled();
  expect(h.requests).toMatchObject([{ model: "manual", newProvider: { baseUrl: "http://second.invalid:11434" } }]);
  h.wizard.dispose();
});

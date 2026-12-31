import { expect, test, vi } from "vitest";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
import { scheduleFormInput } from "../../web-ui/app/components/schedules/form.js";
// @ts-expect-error Browser module exercised through the rendered picker.
import { bindScheduleModelPicker, scheduleModelField } from "../../web-ui/app/components/schedules/model-picker.js";
// @ts-expect-error Browser module exercised through the rendered workspace.
import { createSchedulesWorkspace } from "../../web-ui/app/components/schedules/workspace.js";

const profiles = [
  { id: "profile-a", label: "Gemma E4B", provider: "ollama", providerId: "studio" },
  { id: "profile-b", label: "Gemma E4B", provider: "llamacpp", providerId: "mac" },
];

function picker(models = profiles, selected = "profile-a") {
  const document = { activeElement: null } as FakeDocument;
  const form = new FakeElement("form", document);
  form.innerHTML = scheduleModelField(models, selected, selected);
  const select = form.querySelector('[name="modelProfileId"]')!;
  select.value = select.querySelector("option[selected]")?.value ?? "";
  const changed = vi.fn();
  select.addEventListener("change", changed);
  // Native dispatchEvent also works on controls hidden behind a custom menu.
  Object.assign(select, { dispatchEvent(event: Event) {
    for (const listener of select.listeners.get(event.type) ?? []) listener(event);
  } });
  bindScheduleModelPicker(form);
  const trigger = form.querySelector("[data-model-trigger]")!;
  const choice = (id: string) => form.querySelector(`[data-profile-option="${id}"]`)!;
  return { select, document, form, trigger, choice, changed };
}

test("schedule model choice keeps provider names visible without changing profile values", () => {
  const { trigger, choice, select, changed, document } = picker();
  expect(trigger.textContent).toContain("Ollama");
  expect(choice("profile-b").textContent).toContain("llama.cpp");
  expect(choice("profile-b").textContent).toContain("profile-b");
  trigger.dispatch("click");
  expect(document.activeElement).toBe(choice("profile-a"));
  choice("profile-b").dispatch("click");
  expect(changed).toHaveBeenCalledOnce();
  expect(trigger.textContent).toContain("llama.cpp");
  expect(trigger.textContent).not.toContain("Ollama");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(choice("profile-b").getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(trigger);
  const fields = new FormData();
  fields.set("kind", "daily");
  fields.set("time", "08:00");
  fields.set("modelProfileId", select.value);
  expect(scheduleFormInput(fields).modelProfileId).toBe("profile-b");
});

test("the picker distinguishes two saved connections and escapes custom labels", () => {
  const { trigger, choice } = picker([
    ...profiles,
    { ...profiles[0], id: "profile-c", providerId: "office", label: "<custom>" },
  ]);
  expect(trigger.textContent).toContain("Ollama · studio");
  expect(choice("profile-c").textContent).toContain("Ollama · office");
  expect(choice("profile-c").textContent).toContain("<custom>");
  expect(choice("profile-c").querySelector("custom")).toBeNull();
});

test("an unavailable saved profile stays selected and a new form has no implicit choice", () => {
  const edit = picker(profiles, "missing");
  expect(edit.trigger.textContent).toContain("missing (unavailable)");
  expect(edit.select.value).toBe("missing");
  expect(edit.trigger.textContent).not.toContain("Ollama");
  const create = picker(profiles, "");
  expect(create.trigger.textContent).toContain("Choose a model");
  expect(create.select.value).toBe("");
  expect(create.select.required).toBe(true);
});

test("expanded schedules follow selection and keep each row's conversation and provider", async () => {
  const document = { activeElement: null } as FakeDocument;
  const root = new FakeElement("section", document);
  const jobs = profiles.map(({ id }) => ({
    id, modelProfileId: id, state: "active", sessionId: "chat", timeZone: "UTC",
    schedule: { kind: "daily", at: "09:00" }, title: id, prompt: "Request " + id,
  }));
  const state = {
    models: profiles, jobs, sessions: [{ id: "chat", title: "Daily conversation" }],
    selectedId: jobs[0].id, filter: "active", query: "", runs: [],
  };
  const select = vi.fn((id: string) => { state.selectedId = id; });
  const view = createSchedulesWorkspace({ root, documentRoot: document, actions: { snapshot: () => state, select } });
  const details = root.querySelector(".schedule-details")!;
  Object.assign(details, { classList: { add: vi.fn(), remove: vi.fn() } });
  Object.assign(root.querySelector(".schedules-feedback")!, { classList: { toggle: vi.fn() } });
  view.render(state);
  const rows = root.querySelectorAll("[data-job-id]");
  expect(rows[0].textContent).toContain("Ollama");
  expect(rows[1].textContent).toContain("llama.cpp");
  expect(rows[1].textContent).toContain("Daily conversation");
  expect(details.hidden).toBe(true);
  view.revealJob(state.selectedId);
  view.render(state);
  expect(details.parentElement).toBe(rows[0].parentElement);
  expect(details.textContent).toContain("Request profile-a");
  await rows[0].listeners.get("click")![0]({});
  expect(details.hidden).toBe(true);
  expect(select).not.toHaveBeenCalled();
  await rows[1].listeners.get("click")![0]({});
  expect(select).toHaveBeenCalledExactlyOnceWith("profile-b");
  view.render(state);
  expect(rows[1].getAttribute("aria-expanded")).toBe("true");
  expect(details.parentElement).toBe(rows[1].parentElement);
  expect(details.textContent).toContain("Request profile-b");
  state.selectedId = "removed";
  view.render(state);
  expect(details.textContent).toContain("Schedule unavailable");
});

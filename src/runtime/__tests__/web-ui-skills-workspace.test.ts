import { expect, test, vi } from "vitest";
import { FakeElement } from "./support/fake-element.js";
// @ts-expect-error Browser-only module.
import { createSkillsWorkspace, renderSkillRows } from "../../web-ui/app/components/skills/workspace.js";
// @ts-expect-error Browser-only module.
import { createWorkspaceShell } from "../../web-ui/app/components/workspace-shell.js";
import { createWorkspaceShellHarness } from "./support/workspace-shell-harness.js";
import { readWorkspaceRoute, workspaceRouteUrl } from "../../web-ui/app/lib/workspace-route.js";
const skill = { skillId: "personal/one", name: "My guide", description: "Team conventions", source: "personal", revision: 2, archived: false, content: "Existing guidance" };
const snapshot = { items: [skill], skill, draft: skill.content, dirty: false, archived: false,
  loading: false, reading: false, mutation: "", error: "", message: "" };
function createView(confirmArchive = vi.fn(() => false), supportsBuiltin = true) {
  const document = {} as ConstructorParameters<typeof FakeElement>[1];
  document.createElement = (tag) => new FakeElement(tag, document);
  document.documentElement = document.createElement("html"); document.body = document.createElement("body");
  const root = document.createElement("section"); document.body.append(root);
  const actions = { snapshot: () => ({ ...snapshot, supportsBuiltin }), beginCreate: vi.fn(), cancelCreate: vi.fn(), setCreationField: vi.fn(), select: vi.fn(), setFilter: vi.fn(),
    setBuiltinEnabled: vi.fn(), setDraft: vi.fn(), save: vi.fn(),
    archive: vi.fn(), restore: vi.fn(), refresh: vi.fn(), reloadSelected: vi.fn() };
  const view = createSkillsWorkspace({ root, actions, confirmArchive }); view.render(snapshot);
  return { root, actions, view, confirmArchive };
}

test("list escapes metadata and shows only the selected personal status", () => {
  const evil = { ...skill, skillId: '\" onclick=\"bad()', name: '<img src=x onerror=bad()>', description: '<script>bad()</script>' };
  const html = renderSkillRows({ ...snapshot, items: [evil, { ...skill, name: "Core", source: "system" }, { ...skill, name: "Old", archived: true }] });
  expect(html).toContain("&lt;img"); expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<img");
  expect(html).not.toContain(">Core<"); expect(html).not.toContain(">Old<");
  expect(html).toContain("&quot;");
});

test("editor keeps metadata read-only and treats the content as literal text", () => {
  const f = createView(); const body = '<script>bad()</script>\nשלום';
  f.view.render({ ...snapshot, draft: body, dirty: true, skill: { ...skill, name: "<img>" } });
  expect(f.root.querySelector("[data-skills-name]")!.textContent).toBe("<img>");
  expect(f.root.querySelector("[data-skills-content]")!.value).toBe(body);
  expect(f.root.querySelector("[data-skills-creation-fields]")!.hidden).toBe(true);
  expect(f.root.querySelector("[data-skills-new-name]")!.disabled).toBe(true);
  const editor = f.root.querySelector("[data-skills-content]")!; editor.value = "Changed"; editor.dispatch("input");
  expect(f.actions.setDraft).toHaveBeenCalledExactlyOnceWith("Changed");
  f.root.querySelector("[data-skills-form]")!.dispatch("submit"); expect(f.actions.save).toHaveBeenCalledOnce();
});

test("archive requires confirmation; archived records offer restore without editing", async () => {
  const f = createView(); f.root.querySelector("[data-skills-archive]")!.dispatch("click");
  expect(f.actions.archive).not.toHaveBeenCalled();
  f.confirmArchive.mockReturnValue(true); f.root.querySelector("[data-skills-archive]")!.dispatch("click");
  await vi.waitFor(() => expect(f.actions.archive).toHaveBeenCalledOnce());
  f.view.render({ ...snapshot, skill: { ...skill, archived: true }, archived: true });
  expect(f.root.querySelector("[data-skills-save]")!.hidden).toBe(true);
  expect(f.root.querySelector("[data-skills-archive]")!.hidden).toBe(true);
  f.root.querySelector("[data-skills-restore]")!.dispatch("click"); expect(f.actions.restore).toHaveBeenCalledOnce();
});

test("Skills navigation uses the existing shell, focus and discard guard", async () => {
  const h = createWorkspaceShellHarness(1440);
  let mayLeave = false;
  const shell = createWorkspaceShell({ ...h });
  shell.addWorkspaceGuard(({ from }: { from: string }) => from !== "skills" || mayLeave);
  shell.bind(); shell.load(); h.dom.skillsWorkspaceButton.dispatch("click"); await vi.waitFor(() => expect(shell.activeWorkspace()).toBe("skills")); h.flushFrames();
  expect(shell.activeWorkspace()).toBe("skills");
  expect(h.dom.skillsWorkspacePanel.hidden).toBe(false);
  expect(h.dom.skillsWorkspacePanel.inert).toBe(false);
  expect(h.documentRoot.activeElement).toBe(h.dom.closeSkillsWorkspaceButton);
  expect(await shell.activateWorkspace("chat")).toBe(false);
  mayLeave = true; expect(shell.closeOverlaysOnEscape()).toBe(true);
  await vi.waitFor(() => expect(shell.activeWorkspace()).toBe("chat"));
  expect(h.dom.skillsWorkspacePanel.hidden).toBe(true);
});

test("Skills address preserves environment and excludes unrelated conversation identity", () => {
  const address = workspaceRouteUrl({ workspace: "skills", environment: "dev one", session: "irrelevant" });
  expect(address).toBe("/skills?environment=dev+one");
  expect(readWorkspaceRoute(new URL(address, "http://localhost"))).toMatchObject({ workspace: "skills", environment: "dev one", session: "" });
});

test("creation UI exposes only name, description and content while existing records keep readonly metadata", () => {
  const f = createView();
  f.root.querySelector("[data-skills-new]")!.dispatch("click"); expect(f.actions.beginCreate).toHaveBeenCalledOnce();
  f.view.render({ ...snapshot, skill: null, creating: true, name: "New name", description: "New description", draft: "New content", dirty: true });
  expect(f.root.querySelector("[data-skills-saved-metadata]")!.hidden).toBe(true);
  expect(f.root.querySelector("[data-skills-creation-fields]")!.hidden).toBe(false);
  const name = f.root.querySelector("[data-skills-new-name]")!; expect(name.disabled).toBe(false);
  expect(name.attributes.get("maxlength")).toBe("160"); name.value = "Changed name"; name.dispatch("input");
  expect(f.actions.setCreationField).toHaveBeenCalledExactlyOnceWith("name", "Changed name");
  const description = f.root.querySelector("[data-skills-new-description]")!;
  expect(description.attributes.get("maxlength")).toBe("512"); description.value = "Changed description"; description.dispatch("input");
  expect(f.actions.setCreationField).toHaveBeenLastCalledWith("description", "Changed description");
  expect(f.root.querySelector("[data-skills-save]")!.textContent).toBe("Create Skill");
  expect(f.root.querySelector("[data-skills-archive]")!.hidden).toBe(true);
  expect(f.root.querySelector("[data-skills-reload]")!.hidden).toBe(true);
  f.root.querySelector("[data-skills-cancel]")!.dispatch("click"); expect(f.actions.cancelCreate).toHaveBeenCalledOnce();
  f.view.render(snapshot);
  expect(f.root.querySelector("[data-skills-new-name]")!.disabled).toBe(true);
  expect(f.root.querySelector("[data-skills-new-description]")!.disabled).toBe(true);
  expect(f.root.querySelector("[data-skills-saved-metadata]")!.hidden).toBe(false);
});

test("ABot shows a separate read-only document with a labeled switch per Skill", async () => {
  const { root, view, actions } = createView();
  const tab = root.querySelector('[data-skills-filter="builtin"]')!;
  expect(tab.hidden).toBe(true);
  view.render({ ...snapshot, supportsBuiltin: true });
  tab.dispatch("click");
  expect(actions.setFilter).toHaveBeenCalledExactlyOnceWith("builtin");
  const builtin = { ...skill, source: "system", name: "Built-in", skillId: "core", enabled: false,
    content: "# Instructions\n\n<script>bad()</script>" };
  const state = { ...snapshot, builtin: true, supportsBuiltin: true, environmentId: "staging", skill: builtin,
    items: [builtin, { ...builtin, skillId: "other", name: "Second", enabled: true }, skill] };
  view.render(state);
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(root.querySelector("[data-skills-intro]")!.textContent).toContain("staging");
  expect(root.querySelector("[data-skills-form]")!.hidden).toBe(true);
  expect(root.querySelector("[data-skills-new]")!.hidden).toBe(true);
  const reader = root.querySelector("[data-skills-builtin-content]")!;
  expect(reader.hidden).toBe(false);
  expect(reader.querySelector("h1")!.textContent).toBe("Instructions");
  expect(reader.querySelector("script")).toBeNull();
  expect(reader.querySelector("textarea")).toBeNull();
  expect(root.querySelectorAll("[data-skill-id]")).toHaveLength(2);
  const switches = root.querySelectorAll('[role="switch"]') as (FakeElement & { checked: boolean })[];
  expect(switches.map((toggle) => toggle.checked)).toEqual([false, true]);
  expect(switches[0].getAttribute("aria-label")).toBe("Enable Built-in");
  switches[0].checked = true;
  switches[0].focus();
  switches[0].dispatch("change");
  expect(actions.setBuiltinEnabled).toHaveBeenCalledExactlyOnceWith("core", true);
  expect(actions.select).not.toHaveBeenCalled();
  view.render({ ...state, mutation: "toggle" });
  expect(root.querySelector("[data-skills-intro]")!.textContent).toContain("Saving changes in staging");
  expect(switches.every((toggle) => toggle.disabled)).toBe(true);
  root.ownerDocument.body.focus();
  view.render({ ...state, error: "Failed to save" });
  await Promise.resolve();
  expect(root.ownerDocument.activeElement).toBe(switches[0]);
  expect(switches[0].checked).toBe(false);
  expect(switches[0].disabled).toBe(false);
  expect(root.querySelector("[data-skills-error]")!.textContent).toBe("Failed to save");
  root.querySelector('[data-skill-id="other"]')!.dispatch("click");
  expect(actions.select).toHaveBeenCalledExactlyOnceWith("other");
  view.render(snapshot);
  expect(reader.hidden).toBe(true);
  expect(reader.textContent).toBe("");
  expect(root.querySelector("[data-skills-form]")!.hidden).toBe(false);
});

test("filtering the list preserves the selected Skill draft and clears on a committed tab change", () => {
  const { root, actions, view } = createView();
  const other = { ...skill, skillId: "personal/two", name: "Journal", description: "Daily notes" };
  const state = { ...snapshot, items: [skill, other], draft: "In progress", dirty: true };
  view.render(state);
  const search = root.querySelector("[data-skills-search]")!;
  const rows = root.querySelectorAll(".skills-list-row");
  search.value = "DAILY notes";
  search.dispatch("input");
  expect(rows.map(row => row.hidden)).toEqual([true, false]);
  search.value = "personal/one";
  search.dispatch("input");
  expect(rows.map(row => row.hidden)).toEqual([false, true]);
  search.value = "missing";
  search.dispatch("input");
  expect(root.querySelector("[data-skills-no-match]")!.hidden).toBe(false);
  expect(root.querySelector("[data-skills-content]")!.value).toBe("In progress");
  expect(actions.select).not.toHaveBeenCalled();
  expect(actions.setDraft).not.toHaveBeenCalled();
  root.querySelector('[data-skills-filter="archived"]')!.dispatch("click");
  expect(actions.setFilter).toHaveBeenCalledExactlyOnceWith("archived");
  expect(search.value).toBe("missing");
  view.render({ ...snapshot, archived: true, skill: null });
  expect(search.value).toBe("");
  expect(root.querySelector("[data-skills-no-match]")!.hidden).toBe(true);
});

test("list and detail navigation keeps the selected record without changing it", async () => {
  const { root, actions, view } = createView();
  const layout = root.querySelector("[data-skills-layout]")!;
  const original = root.querySelector("[data-skill-id]")!;
  root.querySelector("[data-skills-back]")!.dispatch("click");
  expect(layout.dataset.showDetails).toBe("false");
  expect(root.ownerDocument.activeElement).toBe(original);
  actions.select.mockResolvedValue(true);
  original.dispatch("click");
  await Promise.resolve();
  expect(layout.dataset.showDetails).toBe("true");
  view.render({ ...snapshot, skill: null, reading: true });
  view.render(snapshot);
  expect(layout.dataset.showDetails).toBe("true");
  expect(actions.select).toHaveBeenCalledExactlyOnceWith(skill.skillId);
  expect(actions.save).not.toHaveBeenCalled();
});

test("keyboard navigation skips unsupported tabs and waits for the controller's discard guard", async () => {
  const { root, actions, view } = createView(undefined, false);
  const active = root.querySelector('[data-skills-filter="active"]')!;
  const archived = root.querySelector('[data-skills-filter="archived"]')!;
  active.focus();
  const keydown = active.listeners.get("keydown")![0];
  actions.setFilter.mockResolvedValue(false);
  keydown({ key: "End", preventDefault: vi.fn() });
  await Promise.resolve();
  expect(actions.setFilter).toHaveBeenCalledExactlyOnceWith("archived");
  expect(active.getAttribute("aria-selected")).toBe("true");
  expect(root.ownerDocument.activeElement).toBe(active);
  actions.setFilter.mockImplementation(async () => {
    view.render({ ...snapshot, archived: true, skill: null });
    return true;
  });
  keydown({ key: "ArrowLeft", preventDefault: vi.fn() });
  await Promise.resolve();
  expect(archived.getAttribute("aria-selected")).toBe("true");
  expect(root.ownerDocument.activeElement).toBe(archived);
  expect(root.querySelector("[data-skills-panel]")!.getAttribute("aria-labelledby")).toBe(archived.getAttribute("id"));
});

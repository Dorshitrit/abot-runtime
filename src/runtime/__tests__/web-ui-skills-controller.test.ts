import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module.
import { createSkillsController } from "../../web-ui/app/controllers/skills-controller.js";
// @ts-expect-error Browser-only module.
import { createSkillRequests } from "../../web-ui/app/services/runtime-web-client/skills.js";
// @ts-expect-error Browser-only module.
import { prepareEnvironmentWorkspaceChanges } from "../../web-ui/app/controllers/environment-workspace-preparation.js";

const skill = { skillId: "personal/one", name: "My guide", description: "Team conventions",
  source: "personal", revision: 2, archived: false, content: "Existing guidance" };
function deferred<T>() { let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
function fixture(overrides = {}) {
  let environment = "dev";
  const client = {
    supportsSkills: () => true,
    createPersonalSkill: vi.fn(async (input: { name: string; description: string; content: string }) => ({ skill: { ...skill, ...input, skillId: "personal-created", revision: 1 } })),
    listPersonalSkills: vi.fn(async () => ({ items: [skill] })),
    readPersonalSkill: vi.fn(async () => ({ skill: { ...skill } })),
    updatePersonalSkill: vi.fn(async (_id: string, content: string) => ({ skill: { ...skill, revision: 3, content } })),
    archivePersonalSkill: vi.fn(async () => ({ skill: { ...skill, archived: true, revision: 3 } })),
    restorePersonalSkill: vi.fn(async () => ({ skill: { ...skill, revision: 3 } })),
    ...overrides,
  };
  const confirmDiscard = vi.fn(() => false);
  const controller = createSkillsController({ client, getEnvironmentId: () => environment, render: vi.fn(), confirmDiscard });
  return { client, controller, confirmDiscard, setEnvironment(value: string) { environment = value; controller.environmentChanged(); } };
}

 test("client binds IDs, environment and revisions, and refuses bridge transport", async () => {
  let backend = "runtime";
  const requestApi = vi.fn(async () => ({ ok: true }));
  const client = createSkillRequests({ requestApi, getEnvironmentId: () => "dev one", getConfig: () => ({ backend }) });
  await client.createPersonalSkill({ name: "N", description: "D", content: "C", skillId: "ignored" });
  await client.listPersonalSkills();
  await client.readPersonalSkill("personal/a");
  await client.updatePersonalSkill("personal/a", "new", 2);
  await client.archivePersonalSkill("personal/a", 3);
  await client.restorePersonalSkill("personal/a", 4);
  await client.listBuiltinSkills();
  await client.readBuiltinSkill("builtin/a", "other env");
  await client.setBuiltinSkillEnabled("builtin/a", false, 5, "other env");
  expect(requestApi.mock.calls).toEqual([
    ["/runtime/skills?environment=dev%20one", { method: "POST", body: JSON.stringify({ name: "N", description: "D", content: "C" }) }],
    ["/runtime/skills?environment=dev%20one", undefined],
    ["/runtime/skills/personal%2Fa?environment=dev%20one", undefined],
    ["/runtime/skills/personal%2Fa?environment=dev%20one", { method: "PATCH", body: JSON.stringify({ content: "new", expectedRevision: 2 }) }],
    ["/runtime/skills/personal%2Fa/archive?environment=dev%20one", { method: "POST", body: JSON.stringify({ expectedRevision: 3 }) }],
    ["/runtime/skills/personal%2Fa/restore?environment=dev%20one", { method: "POST", body: JSON.stringify({ expectedRevision: 4 }) }],
    ["/runtime/skills/builtin?environment=dev%20one", undefined],
    ["/runtime/skills/builtin/builtin%2Fa?environment=other%20env", undefined],
    ["/runtime/skills/builtin/builtin%2Fa?environment=other%20env", { method: "PATCH", body: JSON.stringify({ expectedRevision: 5, enabled: false }) }],
  ]);
  backend = "bridge";
  expect(() => client.listPersonalSkills()).toThrow("local Runtime");
  expect(() => client.setBuiltinSkillEnabled("builtin/a", true, 5)).toThrow("local Runtime");
  expect(requestApi).toHaveBeenCalledTimes(9);
});

test("save edits content only and adopts the canonical revision", async () => {
  const f = fixture(); await f.controller.refresh(); await f.controller.select(skill.skillId);
  f.controller.setDraft("Updated guidance");
  expect(await f.controller.save()).toBe(true);
  expect(f.client.updatePersonalSkill).toHaveBeenCalledExactlyOnceWith(skill.skillId, "Updated guidance", 2, "dev");
  expect(f.controller.snapshot()).toMatchObject({ skill: { revision: 3, name: skill.name }, draft: "Updated guidance", dirty: false });
  expect(f.client.readPersonalSkill).toHaveBeenCalledOnce();
});

test("revision conflicts retain the exact draft and selected revision", async () => {
  const f = fixture({ updatePersonalSkill: vi.fn(async () => { throw Object.assign(new Error("conflict"), { code: "knowledge_skill_revision_conflict" }); }) });
  await f.controller.refresh(); await f.controller.select(skill.skillId); f.controller.setDraft("Keep this edit");
  expect(await f.controller.save()).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ draft: "Keep this edit", dirty: true, skill: { revision: 2 }, mutation: "" });
  expect(f.controller.snapshot().error).toContain("changed elsewhere");
});

test("archived records are read-only and restore uses the observed revision", async () => {
  const f = fixture({ readPersonalSkill: vi.fn(async () => ({ skill: { ...skill, archived: true } })) });
  await f.controller.refresh(); await f.controller.select(skill.skillId);
  f.controller.setDraft("Must not change");
  expect(f.controller.snapshot().draft).toBe(skill.content);
  expect(await f.controller.save()).toBe(false);
  expect(await f.controller.archive()).toBe(false);
  expect(await f.controller.restore()).toBe(true);
  expect(f.client.restorePersonalSkill).toHaveBeenCalledExactlyOnceWith(skill.skillId, 2, "dev");
  expect(f.client.updatePersonalSkill).not.toHaveBeenCalled();
});

test("a blocked restore explains the name conflict and leaves the archived Skill selected", async () => {
  const archived = { ...skill, archived: true };
  const f = fixture({
    listPersonalSkills: vi.fn(async () => ({ items: [archived] })),
    readPersonalSkill: vi.fn(async () => ({ skill: archived })),
    restorePersonalSkill: vi.fn(async () => { throw Object.assign(new Error("conflict"), { code: "knowledge_skill_name_duplicate" }); }),
  });
  await f.controller.refresh();
  await f.controller.setArchived(true);
  await f.controller.select(archived.skillId);
  expect(await f.controller.restore()).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ archived: true, skill: archived, draft: skill.content,
    mutation: "", message: "", error: expect.stringMatching(/name/i) });
});

test("core records never enter the personal list or editor", async () => {
  const f = fixture({ listPersonalSkills: vi.fn(async () => ({ items: [{ ...skill, source: "system" }] })) });
  await f.controller.refresh();
  expect(f.controller.snapshot().items).toEqual([]);
  expect(await f.controller.select(skill.skillId)).toBe(false);
  expect(f.client.readPersonalSkill).not.toHaveBeenCalled();
});

test("late reads cannot fill another environment, even after dev-prod-dev", async () => {
  const pending = deferred<{ skill: typeof skill }>();
  const f = fixture({ readPersonalSkill: vi.fn(() => pending.promise) });
  await f.controller.refresh(); const reading = f.controller.select(skill.skillId);
  f.setEnvironment("prod"); f.setEnvironment("dev");
  pending.resolve({ skill }); await reading;
  expect(f.controller.snapshot()).toMatchObject({ skill: null, draft: "", reading: false });
});

test("late mutation results cannot overwrite a new environment", async () => {
  const pending = deferred<{ skill: typeof skill }>();
  const f = fixture({ updatePersonalSkill: vi.fn(() => pending.promise) });
  await f.controller.refresh(); await f.controller.select(skill.skillId); f.controller.setDraft("Changed");
  const saving = f.controller.save();
  expect(await f.controller.prepareLeave()).toBe(false);
  f.setEnvironment("prod"); pending.resolve({ skill: { ...skill, content: "Changed" } });
  expect(await saving).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ skill: null, draft: "", message: "", mutation: "" });
});

test("workspace and environment guards keep drafts until the full transition commits", async () => {
  const f = fixture(); await f.controller.refresh(); await f.controller.select(skill.skillId); f.controller.setDraft("Unsaved");
  const schedules = { prepareEnvironmentChange: vi.fn(() => true) };
  const config = { prepareDiscardChanges: vi.fn(() => true) };
  const skills = { prepareEnvironmentChange: f.controller.prepareLeave };
  expect(await prepareEnvironmentWorkspaceChanges(schedules, config, skills)).toBeNull();
  expect(f.controller.snapshot().draft).toBe("Unsaved");
  f.confirmDiscard.mockReturnValue(true);
  const prepared = await prepareEnvironmentWorkspaceChanges(schedules, config, skills);
  expect(f.controller.snapshot().draft).toBe("Unsaved");
  expect(prepared.canCommit()).toBe(true);
  f.controller.setDraft("Newer unsaved");
  expect(prepared.canCommit()).toBe(false);
  const current = await prepareEnvironmentWorkspaceChanges(schedules, config, skills); current();
  expect(f.controller.snapshot().draft).toBe(skill.content);
  expect(f.controller.isDirty()).toBe(false);
});

test("selecting another Skill or filter respects the unsaved-change guard", async () => {
  const f = fixture(); await f.controller.refresh(); await f.controller.select(skill.skillId); f.controller.setDraft("Unsaved");
  expect(await f.controller.setArchived(true)).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ archived: false, draft: "Unsaved" });
  f.confirmDiscard.mockReturnValue(true);
  expect(await f.controller.setArchived(true)).toBe(true);
  expect(f.controller.snapshot()).toMatchObject({ archived: true, skill: null });
});

async function fillCreation(controller: ReturnType<typeof createSkillsController>) {
  expect(await controller.beginCreate()).toBe(true);
  controller.setCreationField("name", "New personal guide");
  controller.setCreationField("description", "How to work together");
  controller.setDraft("Follow the agreed process.");
}

test("creation sends only editable fields and selects the canonical new Skill", async () => {
  const f = fixture(); await fillCreation(f.controller);
  expect(await f.controller.save()).toBe(true);
  expect(f.client.createPersonalSkill).toHaveBeenCalledExactlyOnceWith({ name: "New personal guide", description: "How to work together", content: "Follow the agreed process." }, "dev");
  expect(f.controller.snapshot()).toMatchObject({ creating: false, archived: false, dirty: false,
    skill: { skillId: "personal-created", revision: 1, name: "New personal guide" } });
});

test.each(["name", "description", "content"])("a new %s draft is protected by cancellation and navigation", async (field) => {
  const f = fixture(); await f.controller.beginCreate();
  if (field === "content") f.controller.setDraft("Unsaved content");
  else f.controller.setCreationField(field, "Unsaved metadata");
  expect(f.controller.isDirty()).toBe(true);
  expect(await f.controller.prepareLeave()).toBe(false);
  expect(await f.controller.cancelCreate()).toBe(false);
  expect(await f.controller.beginCreate()).toBe(false);
  f.confirmDiscard.mockReturnValue(true);
  expect(await f.controller.cancelCreate()).toBe(true);
  expect(f.controller.snapshot()).toMatchObject({ creating: false, name: "", description: "", draft: "", dirty: false });
});

test("creation failure preserves every field and permits retry", async () => {
  const f = fixture({ createPersonalSkill: vi.fn(async () => { throw new Error("Storage unavailable"); }) });
  await fillCreation(f.controller);
  expect(await f.controller.save()).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ creating: true, name: "New personal guide", description: "How to work together",
    draft: "Follow the agreed process.", dirty: true, mutation: "", error: "Storage unavailable" });
});

test("a name conflict keeps the draft so creation can be retried with just a new name", async () => {
  const f = fixture();
  f.client.createPersonalSkill.mockRejectedValueOnce(Object.assign(new Error("conflict"), {
    code: "knowledge_skill_name_duplicate",
  }));
  await fillCreation(f.controller);
  expect(await f.controller.save()).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ creating: true, dirty: true, error: expect.stringMatching(/name/i),
    name: "New personal guide", draft: "Follow the agreed process.", description: "How to work together" });
  f.controller.setCreationField("name", "Distinct guide");
  expect(await f.controller.save()).toBe(true);
  expect(f.client.createPersonalSkill).toHaveBeenLastCalledWith({ name: "Distinct guide",
    description: "How to work together", content: "Follow the agreed process." }, "dev");
});

test("pending creation blocks leaving and a late result cannot repopulate a changed environment", async () => {
  const pending = deferred<{ skill: typeof skill }>();
  const f = fixture({ createPersonalSkill: vi.fn(() => pending.promise) });
  await fillCreation(f.controller); const saving = f.controller.save();
  expect(await f.controller.prepareLeave()).toBe(false);
  expect(await f.controller.cancelCreate()).toBe(false);
  expect(await f.controller.beginCreate()).toBe(false);
  f.setEnvironment("prod"); f.setEnvironment("dev"); pending.resolve({ skill });
  expect(await saving).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ skill: null, creating: false, name: "", description: "", draft: "", message: "" });
});

test("creation validates metadata and UTF-8 content bounds before transport", async () => {
  const f = fixture(); await f.controller.beginCreate();
  expect(await f.controller.save()).toBe(false);
  await fillCreation(f.controller);
  f.controller.setCreationField("name", "n".repeat(161));
  expect(await f.controller.save()).toBe(false);
  f.controller.setCreationField("name", "Name"); f.controller.setCreationField("description", "d".repeat(513));
  expect(await f.controller.save()).toBe(false);
  f.controller.setCreationField("description", "Description"); f.controller.setDraft("א".repeat(32769));
  expect(await f.controller.save()).toBe(false);
  expect(f.controller.snapshot().error).toContain("64 KiB");
  expect(f.client.createPersonalSkill).not.toHaveBeenCalled();
});

const builtin = { skillId: "example", name: "Example", description: "Example instructions",
  source: "system", enabled: true, revision: 1, content: "# Example" };
const disabled = { ...builtin, skillId: "other", name: "Other", enabled: false, content: "# Other" };
function builtinFixture() {
  const listBuiltinSkills = vi.fn(async () => ({ items: [builtin, disabled, skill] }));
  const readBuiltinSkill = vi.fn(async (id: string) => ({ skill: id === disabled.skillId ? disabled : builtin }));
  const setBuiltinSkillEnabled = vi.fn(async (id: string, enabled: boolean) =>
    ({ skill: { ...(id === disabled.skillId ? disabled : builtin), enabled, revision: 2 } }));
  return { ...fixture({ listBuiltinSkills, readBuiltinSkill, setBuiltinSkillEnabled }),
    listBuiltinSkills, readBuiltinSkill, setBuiltinSkillEnabled };
}

test("the ABot tab is optional, loads on demand and respects a personal creation draft", async () => {
  const personalOnly = fixture();
  expect(await personalOnly.controller.setFilter("builtin")).toBe(false);
  const f = builtinFixture();
  await fillCreation(f.controller);
  expect(await f.controller.setFilter("builtin")).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ builtin: false, dirty: true, name: "New personal guide" });
  expect(f.listBuiltinSkills).not.toHaveBeenCalled();
  f.confirmDiscard.mockReturnValue(true);
  expect(await f.controller.setFilter("builtin")).toBe(true);
  expect(f.listBuiltinSkills).toHaveBeenCalledExactlyOnceWith("dev");
  expect(f.readBuiltinSkill).toHaveBeenCalledExactlyOnceWith(builtin.skillId, "dev");
  expect(f.controller.snapshot()).toMatchObject({ builtin: true, items: [builtin, disabled], skill: builtin,
    creating: false, dirty: false, draft: "" });
  await f.controller.setArchived(true);
  expect(f.controller.snapshot()).toMatchObject({ builtin: false, archived: true, items: [skill], skill: null });
});

test("disabled ABot Skills remain readable without authoring, archive or restore actions", async () => {
  const f = builtinFixture();
  await f.controller.setFilter("builtin");
  await f.controller.select(disabled.skillId);
  f.controller.setDraft("Overwrite");
  expect(f.controller.snapshot()).toMatchObject({ skill: disabled, draft: "", dirty: false });
  for (const action of ["beginCreate", "save", "archive", "restore"]) expect(await f.controller[action]()).toBe(false);
  expect(f.client.updatePersonalSkill).not.toHaveBeenCalled();
  expect(f.client.archivePersonalSkill).not.toHaveBeenCalled();
  expect(f.client.restorePersonalSkill).not.toHaveBeenCalled();
  expect(f.setBuiltinSkillEnabled).not.toHaveBeenCalled();
});

test("a switch updates its own revision and leaves a different Skill open", async () => {
  const f = builtinFixture();
  await f.controller.setFilter("builtin");
  expect(await f.controller.setBuiltinEnabled(disabled.skillId, true)).toBe(true);
  expect(f.setBuiltinSkillEnabled).toHaveBeenCalledExactlyOnceWith(disabled.skillId, true, 1, "dev");
  expect(f.controller.snapshot()).toMatchObject({ skill: builtin, items: [builtin, { enabled: true, revision: 2 }] });
  expect(await f.controller.setBuiltinEnabled(disabled.skillId, false)).toBe(true);
  expect(f.setBuiltinSkillEnabled).toHaveBeenLastCalledWith(disabled.skillId, false, 2, "dev");
  expect(await f.controller.setBuiltinEnabled(builtin.skillId, false)).toBe(true);
  expect(f.controller.snapshot()).toMatchObject({ dirty: false, skill: { enabled: false, revision: 2 } });
});

test("revision conflicts keep the last confirmed setting until Refresh reloads the view", async () => {
  const f = builtinFixture();
  await f.controller.setFilter("builtin");
  f.setBuiltinSkillEnabled.mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "knowledge_skill_revision_conflict" }));
  expect(await f.controller.setBuiltinEnabled(builtin.skillId, false)).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ mutation: "", skill: builtin,
    items: [builtin, disabled], error: expect.stringContaining("Refresh") });
  const changed = { ...builtin, enabled: false, revision: 3 };
  f.listBuiltinSkills.mockResolvedValueOnce({ items: [changed, disabled] });
  f.readBuiltinSkill.mockResolvedValueOnce({ skill: changed });
  await f.controller.refresh();
  expect(f.controller.snapshot()).toMatchObject({ skill: changed, items: [changed, disabled], error: "" });
});

test("a pending ABot switch blocks overlapping changes and cannot leak across environment changes", async () => {
  const f = builtinFixture();
  await f.controller.setFilter("builtin");
  const pending = deferred<{ skill: typeof builtin }>();
  f.setBuiltinSkillEnabled.mockReturnValueOnce(pending.promise);
  const saving = f.controller.setBuiltinEnabled(builtin.skillId, false);
  expect(await f.controller.prepareLeave()).toBe(false);
  expect(await f.controller.setFilter("active")).toBe(false);
  expect(await f.controller.setBuiltinEnabled(disabled.skillId, true)).toBe(false);
  f.setEnvironment("prod");
  await f.controller.refresh();
  expect(f.listBuiltinSkills).toHaveBeenLastCalledWith("prod");
  expect(f.readBuiltinSkill).toHaveBeenLastCalledWith(builtin.skillId, "prod");
  f.setEnvironment("dev");
  await f.controller.refresh();
  pending.resolve({ skill: { ...builtin, enabled: false, revision: 2 } });
  expect(await saving).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ skill: builtin, message: "", mutation: "" });
});

test("late ABot lists and details never replace personal Skills after changing tabs", async () => {
  const f = builtinFixture();
  const list = deferred<{ items: (typeof builtin)[] }>();
  f.listBuiltinSkills.mockReturnValueOnce(list.promise);
  const listing = f.controller.setFilter("builtin");
  await vi.waitFor(() => expect(f.listBuiltinSkills).toHaveBeenCalledOnce());
  await f.controller.setFilter("active");
  list.resolve({ items: [builtin] });
  await listing;
  expect(f.controller.snapshot()).toMatchObject({ builtin: false, items: [skill], skill: null });
  await f.controller.setFilter("builtin");
  const detail = deferred<{ skill: typeof builtin }>();
  f.readBuiltinSkill.mockReturnValueOnce(detail.promise);
  const reading = f.controller.select(disabled.skillId);
  await vi.waitFor(() => expect(f.readBuiltinSkill).toHaveBeenLastCalledWith(disabled.skillId, "dev"));
  await f.controller.setFilter("active");
  await f.controller.select(skill.skillId);
  detail.resolve({ skill: disabled });
  expect(await reading).toBe(false);
  expect(f.controller.snapshot()).toMatchObject({ builtin: false, skill, draft: skill.content });
});

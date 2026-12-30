import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module.
import { createAgentRecovery } from "../../web-ui/app/components/agents/recovery.js";
// @ts-expect-error Browser-only module.
import { createAgentSchedules } from "../../web-ui/app/components/agents/schedule-controller.js";
// @ts-expect-error Browser-only module.
import { createAgentDrafts } from "../../web-ui/app/components/agents/drafts.js";

const definition = { name: "Researcher", executionPolicy: "supervisor-worker-v1", onboarding: { role: "research" } };
const detail = { agent: { definition }, mission: { id: "task-a", revision: 3 }, recovery: { requiresNewBudget: true } };
const getScope = () => ({ environment: "dev", selected: "research" });
const legacyStandard = { maxAttempts: 6, maxModelCalls: 32, maxTotalTokens: 80_000, maxConsecutiveNoProgress: 2, maxClarificationRounds: 4 };
function draftStore() {
  const values = new Map<string, string>();
  return createAgentDrafts({ getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) });
}
const scheduleFields = { id:"stable", title:"Research", text:"Check the sources", startAt:"2040-09-10T09:00", frequency:"once", maxOccurrences:1 };

test("a legacy creation draft keeps its original ID and task without sending obsolete spending choices", async () => {
  const drafts = draftStore();
  await drafts.write("dev", "research:schedule", { onboarding: JSON.stringify({
    ...scheduleFields, budget: "custom", limits: legacyStandard, budgetPresetVersion: 2,
  }) });
  const client = { listAgentSchedules: async () => ({ schedules: [] }), createAgentSchedule: vi.fn() };
  const view = { schedules: vi.fn() };
  const schedules = createAgentSchedules({ drafts, client, view, getScope, viewport: { crypto: { randomUUID: () => "different" } } });
  await schedules.open(detail);
  await schedules.click({ dataset: { scheduleAction: "new" } });
  expect(view.schedules.mock.lastCall?.[0]).not.toMatch(/budget|limit:|token|model calls/i);
  client.createAgentSchedule.mockRejectedValueOnce(new Error("Missing receipt"));
  await schedules.save();
  const saved = JSON.parse(drafts.read("dev", "research:schedule").onboarding);
  expect(saved).toEqual(scheduleFields);
  schedules.close();
  await schedules.open(detail);
  await schedules.click({ dataset: { scheduleAction: "new" } });
  await schedules.save();
  for (const call of client.createAgentSchedule.mock.calls) {
    expect(call).toEqual(["research", {
      id: "stable", title: "Research", text: "Check the sources", startAt: new Date(scheduleFields.startAt).toISOString(),
      intervalMs: null, maxOccurrences: 1,
    }, "dev"]);
  }
  expect(client.createAgentSchedule).toHaveBeenCalledTimes(2);
});

test("a recurring schedule saves its frequency and total occurrences directly", async () => {
  const client = { listAgentSchedules: async () => ({ schedules: [] }), createAgentSchedule: vi.fn() };
  const view = { schedules: vi.fn() };
  const schedules = createAgentSchedules({ drafts: draftStore(), client, view, getScope, viewport: { crypto: { randomUUID: () => "new" } } });
  await schedules.open(detail);
  expect(view.schedules.mock.lastCall?.[0]).not.toMatch(/budget|limit:|token|model calls/i);
  await schedules.click({ dataset: { scheduleAction: "new" } });
  await schedules.click({ dataset: { scheduleFrequency: "daily" } });
  expect(view.schedules.mock.lastCall?.[0]).toContain('name="schedule:maxOccurrences"');
  for (const [key, value] of Object.entries({ title: "Daily review", text: "Check reports", startAt: scheduleFields.startAt, maxOccurrences: "12" })) {
    await schedules.change({ name: "schedule:" + key, value });
  }
  await Promise.all([schedules.save(), schedules.save()]);
  expect(client.createAgentSchedule).toHaveBeenCalledExactlyOnceWith("research", {
    id: "new", title: "Daily review", text: "Check reports", startAt: new Date(scheduleFields.startAt).toISOString(),
    intervalMs: 86_400_000, maxOccurrences: 12,
  }, "dev");
});

test("restoring a schedule edit preserves its stored limits even if the draft carries different values", async () => {
  const drafts = draftStore();
  const record = { ...scheduleFields, status: "active", occurrences: [], intervalMs: null, revision: 3, limits: legacyStandard };
  const client = { listAgentSchedules: async () => ({ schedules: [record] }), updateAgentSchedule: vi.fn() };
  const schedules = createAgentSchedules({ drafts, client, view: { schedules: vi.fn() }, getScope, viewport: { crypto: { randomUUID: () => "different" } } });
  await drafts.write("dev", "research:schedule", { onboarding: JSON.stringify({
    ...scheduleFields, editing: true, expectedRevision: 3, limits: { ...legacyStandard, maxAttempts: 200 },
  }) });
  await schedules.open(detail);
  await schedules.click({ dataset: { scheduleAction: "new" } });
  await schedules.change({ name: "schedule:title", value: "Edited title" });
  await schedules.save();
  expect(client.updateAgentSchedule).toHaveBeenCalledExactlyOnceWith("research", "stable",
    expect.objectContaining({ expectedRevision: 3, title: "Edited title", limits: legacyStandard }), "dev");
});

test("an obsolete edit cannot overwrite another schedule revision or create a new schedule", async () => {
  const drafts = draftStore();
  const record = { ...scheduleFields, status: "active", occurrences: [], intervalMs: null, revision: 4, limits: legacyStandard };
  const client = { listAgentSchedules: async () => ({ schedules: [record] }), updateAgentSchedule: vi.fn(), createAgentSchedule: vi.fn() };
  const view = { schedules: vi.fn() };
  const schedules = createAgentSchedules({ drafts, client, view, getScope, viewport: { crypto: { randomUUID: () => "different" } } });
  const saved = JSON.stringify({ ...scheduleFields, editing: true, expectedRevision: 3 });
  await drafts.write("dev", "research:schedule", { onboarding: saved });
  await schedules.open(detail);
  await schedules.click({ dataset: { scheduleAction: "new" } });
  await schedules.save();
  expect(view.schedules.mock.lastCall?.[0]).toContain("This schedule changed");
  expect(client.createAgentSchedule).not.toHaveBeenCalled();
  expect(client.updateAgentSchedule).not.toHaveBeenCalled();
  expect(drafts.read("dev", "research:schedule").onboarding).toBe(saved);
});

function recoveryHarness() {
  const drafts = draftStore();
  const panel = { hidden:false, innerHTML:"", focus:vi.fn() };
  const act = vi.fn(async () => true);
  const form = createAgentRecovery({ getScope, drafts, act, view:{query:() => panel} });
  return { drafts, panel, act, form };
}

test("uncertain work needs explicit instructions tied to the same task revision", async () => {
  const { form, panel, act, drafts } = recoveryHarness();
  form.open(detail);
  expect(panel.innerHTML).toContain("Some actions may already have run");
  expect(panel.innerHTML).not.toMatch(/budget|limit:|model calls/i);
  await form.submit();
  expect(act).not.toHaveBeenCalled();
  await form.change({ name: "recoveryText", value: "Verify the saved work before continuing." });
  form.close();
  for (const mission of [{ id: "other", revision: 3 }, { id: "task-a", revision: 4 }]) {
    form.open({ ...detail, mission });
    expect(panel.innerHTML).not.toContain("Verify the saved work");
    await form.submit();
    expect(act).not.toHaveBeenCalled();
    form.close();
  }
  form.open(detail);
  expect(panel.innerHTML).toContain("Verify the saved work");
  await Promise.all([form.submit(), form.submit()]);
  expect(act).toHaveBeenCalledExactlyOnceWith("resume", "research", { text: "Verify the saved work before continuing." });
  expect(drafts.read("dev", "research:resume").onboarding).toBeUndefined();
});

test("a legacy recovery draft restores only the text and waits for confirmation", async () => {
  const { drafts, form, panel, act } = recoveryHarness();
  await drafts.write("dev", "research:resume", { text: "Previous written decision", onboarding: JSON.stringify({ budget: "short", limits: legacyStandard }) });
  form.open(detail);
  expect(panel.innerHTML).toContain("Previous written decision");
  expect(panel.innerHTML).toContain("Authorize new work");
  expect(act).not.toHaveBeenCalled();
  await form.submit();
  expect(act).toHaveBeenCalledExactlyOnceWith("resume", "research", { text: "Previous written decision" });
});

test.each([null, undefined, legacyStandard])("editing the title preserves cadence and the stored limits %j", async limits => {
  const initial = { ...scheduleFields, startAt: "2040-01-01T11:25:10.500Z", nextRunAt: "2040-01-02T11:25:10.500Z",
    revision: 5, status: "active", intervalMs: 7_200_000, maxOccurrences: 8, limits, occurrences: [{}] };
  const client = { listAgentSchedules: async () => ({ schedules: [initial] }), updateAgentSchedule: vi.fn() };
  const view = { schedules: vi.fn() };
  const schedules = createAgentSchedules({ drafts: draftStore(), client, view, getScope, viewport: { crypto: { randomUUID: () => "unused" } } });
  await schedules.open(detail);
  await schedules.click({ dataset: { scheduleEdit: initial.id } });
  expect(view.schedules.mock.lastCall?.[0]).toContain('data-schedule-frequency="existing" aria-pressed="true">Every 2 hours');
  await schedules.change({ name: "schedule:title", value: "New title" });
  await schedules.save();
  expect(client.updateAgentSchedule).toHaveBeenCalledExactlyOnceWith("research", initial.id, {
    title: "New title", text: initial.text, ...(limits != null && { limits }), intervalMs: 7_200_000,
    maxOccurrences: 8, startAt: initial.nextRunAt, expectedRevision: 5,
  }, "dev");
});

test("a failed recovery preserves text without replaying it when a different mission arrives", async () => {
  const { drafts, form, panel, act } = recoveryHarness();
  act.mockResolvedValueOnce(false);
  form.open({ ...detail, standaloneConversation: true });
  expect(panel.innerHTML).toContain("Authorize new reply");
  await form.change({ name: "recoveryText", value: "Check the last message" });
  await form.submit();
  expect(form.isOpen()).toBe(true);
  expect(drafts.read("dev", "research:resume").text).toBe("Check the last message");
  form.sync({ ...detail, status: "awaiting_user_decision", mission: { id: "other", revision: 3 } });
  expect(form.isOpen()).toBe(false);
  await form.submit();
  expect(act).toHaveBeenCalledExactlyOnceWith("resume", "research", { text: "Check the last message" });
});

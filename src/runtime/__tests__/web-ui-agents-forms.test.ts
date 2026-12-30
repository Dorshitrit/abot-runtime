import { previewAgentAuthoring, formDefinition } from "./support/agent-authoring-form-fixture.js";
import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module.
import { createAgentWizard } from "../../web-ui/app/components/agents/wizard-controller.js";
// @ts-expect-error Browser-only module.
import { createAgentDrafts } from "../../web-ui/app/components/agents/drafts.js";
// @ts-expect-error Browser-only module.
import { createAgentSchedules, validateAgentScheduleForm } from "../../web-ui/app/components/agents/schedule-controller.js";
// @ts-expect-error Browser-only module.
import { emptyAgentDraft } from "../../web-ui/app/components/agents/onboarding-options.js";
// @ts-expect-error Browser-only module.
import { renderAgentOnboarding } from "../../web-ui/app/components/agents/onboarding.js";

function draft() {
  const form = { ...emptyAgentDraft(), role: "research", outputs: ["recommendations"], name: "Scout", modelProfileId: "local" };
  return form;
}
function storage() { const values = new Map<string, string>(); return { getItem: (key: string) => values.get(key), setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }) }; }

const profiles = [
  { id: "profile-a", executionPolicy: "execution-agent-v1" },
  { id: "profile-b", executionPolicy: "supervisor-worker-v1" },
  { id: "legacy-profile" },
  { id: "legacy-super" },
];

function wizardHarness(preview: (input: Parameters<typeof previewAgentAuthoring>[0]) => Promise<{ preview: { basePrompt: string } }> = previewAgentAuthoring) {
  const drafts = createAgentDrafts(storage());
  const client = { previewAgentAuthoring: preview,
    createAgent: vi.fn(async (_input: unknown) => ({ id: "scout" })),
    updateAgent: vi.fn(async (_id: string, _input: unknown) => ({ id: "scout" })),
  };
  let markup = "";
  const onSaved = vi.fn();
  const wizard = createAgentWizard({
    client, drafts, view: { query: () => null, wizard: (state: unknown) => { markup = state ? renderAgentOnboarding(state) : ""; } },
    getScope: () => ({ environment: "dev" }), getModels: () => profiles, getRevision: () => 5, onSaved,
  });
  async function start(role = "research") {
    wizard.open();
    await wizard.choose("role", role); await wizard.submit();
    await wizard.choose("outputs", "comparisons"); await wizard.submit();
    await wizard.submit();
  }
  return { wizard, client, drafts, start, onSaved, markup: () => markup };
}

describe("Interactive agent configuration", () => {
  test.each([
    ["research", "profile-a"], ["coding", "profile-b"], ["everyday", "profile-b"],
    ["writing", "profile-a"], ["planning", "profile-a"], ["coding", "legacy-profile"],
  ])("%s, %s previews and submits the chosen configuration without a spending preset", async (role, profile) => {
    const h = wizardHarness(async ({ authoring }) => {
      expect(authoring).not.toHaveProperty("limits");
      expect(authoring.onboarding).not.toHaveProperty("budget");
      return { preview: { basePrompt: "Your instructions" } };
    });
    await h.start(role);
    await h.wizard.choose("modelProfileId", profile);
    expect(h.markup()).toContain("Your instructions");
    expect(h.markup()).not.toMatch(/budget|limit:|model calls/i);
    await h.wizard.submit();
    expect(h.client.createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      authoring: expect.objectContaining({ modelProfileId: profile, onboarding: expect.objectContaining({ role }) }),
    }), "dev");
    const input = h.client.createAgent.mock.calls[0]![0];
    expect(input).not.toHaveProperty("authoring.limits");
    expect(input).not.toHaveProperty("authoring.onboarding.budget");
  });

  test("a delayed preview from the previous model cannot replace the current instructions", async () => {
    let finish!: () => void;
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const h = wizardHarness(async input => {
      if (input.authoring.modelProfileId === "profile-a") await hold;
      return { preview: { basePrompt: "Instructions for " + input.authoring.modelProfileId } };
    });
    await h.start();
    const old = h.wizard.choose("modelProfileId", "profile-a");
    await h.wizard.choose("modelProfileId", "profile-b");
    finish(); await old;
    expect(h.markup()).toContain("Instructions for profile-b");
    expect(h.markup()).not.toContain("Instructions for profile-a");
    expect(h.markup()).toMatch(/data-value="profile-b" aria-pressed="true"/);
  });

  test("a committed creation receipt selects its durable agent ID once when a detail refetch is required", async () => {
    const h = wizardHarness();
    h.client.createAgent.mockResolvedValueOnce({ targetAgentId: "created", needsRefetch: true } as unknown as { id: string });
    await h.start(); await h.wizard.choose("modelProfileId", "profile-a");
    await h.wizard.submit(); await h.wizard.submit();
    expect(h.client.createAgent).toHaveBeenCalledTimes(1);
    expect(h.onSaved).toHaveBeenCalledExactlyOnceWith("created");
    expect(h.drafts.read("dev", "$new").onboarding).toBeUndefined();
  });

  test("editing identity on a long manually authored agent preserves its raw prompt and icon", async () => {
    const saved = { name: "Manual", icon: "original-custom-icon", basePrompt: "  Original instructions.\n".repeat(220),
      modelProfileId: "profile-b", toolPermissionMode: "ask" };
    const h = wizardHarness();
    await h.wizard.open({ agent: { id: "manual", definition: saved } });
    await h.wizard.change({ name: "name", value: "Renamed" });
    await h.wizard.submit();
    expect(h.client.updateAgent).toHaveBeenCalledExactlyOnceWith("manual", {
      definition: { ...saved, name: "Renamed" }, expectedRevision: 5,
    }, "dev");
  });

  test.each(["custom", "standard"])("editing a legacy %s agent preserves its preferences and leaves the source record untouched", async budget => {
    const h = wizardHarness();
    const limits = { maxAttempts: 6, maxModelCalls: 128, maxTotalTokens: 800_000, maxConsecutiveNoProgress: 2, maxClarificationRounds: 4 };
    const definition = {
      ...formDefinition(draft()), modelProfileId: "legacy-super", defaultLimits: limits,
      onboarding: { role: "research", outputs: ["comparisons"], notes: "Prior instructions", budget },
    };
    const original = structuredClone(definition);
    await h.wizard.open({ agent: { id: "scout", definition }, limits });
    expect(h.markup()).not.toMatch(/data-agent-choice="budget"|name="limit:/);
    await h.wizard.choose("modelProfileId", "profile-a");
    await h.wizard.change({ name: "name", value: "Renamed" });
    await h.wizard.submit();
    expect(h.client.updateAgent).toHaveBeenCalledExactlyOnceWith("scout", expect.objectContaining({
      authoring: expect.objectContaining({ modelProfileId: "profile-a", name: "Renamed",
        onboarding: expect.objectContaining({ role: "research", outputs: ["comparisons"], notes: "Prior instructions" }) }),
    }), "dev");
    const saved = h.client.updateAgent.mock.calls[0]![1];
    expect(saved).not.toHaveProperty("authoring.limits");
    expect(saved).not.toHaveProperty("authoring.onboarding.budget");
    expect(definition).toEqual(original);
  });

  test("reopening an unfinished legacy wizard restores the choices without obsolete fields", async () => {
    const h = wizardHarness();
    await h.drafts.write("dev", "$new", { onboarding: JSON.stringify({
      name: "Legacy agent", role: "coding", outputs: ["code"], modelProfileId: "profile-b", budget: "custom",
      limits: { maxModelCalls: "" }, budgetPresetVersion: 2,
    }) });
    h.wizard.open();
    await h.wizard.submit(); await h.wizard.submit(); await h.wizard.submit();
    expect(h.markup()).toContain("Legacy agent");
    await h.wizard.choose("modelProfileId", "profile-a");
    const restored = JSON.parse(h.drafts.read("dev", "$new").onboarding);
    expect(restored).toMatchObject({ role: "coding", outputs: ["code"], modelProfileId: "profile-a" });
    for (const field of ["limits", "budget", "budgetPresetVersion"]) expect(restored).not.toHaveProperty(field);
    await h.wizard.submit();
    const input = h.client.createAgent.mock.calls[0]![0];
    expect(input).not.toHaveProperty("authoring.limits");
    expect(input).not.toHaveProperty("authoring.onboarding.budget");
  });
});

describe("Agent configuration and scheduled work", () => {
  test("editing onboarding never overwrites a saved or uncertain chat submission", async () => {
    const saved = storage(), drafts = createAgentDrafts(saved), form = draft();
    await drafts.write("dev", "a", { text: "Pending task", pendingId: "pending-1", intent: "task" });
    const client = { previewAgentAuthoring, updateAgent: vi.fn(async () => ({ agent: { id: "a" } })) };
    const wizard = createAgentWizard({ client, drafts, view: { wizard: vi.fn(), query: () => ({ focus: vi.fn() }) }, getScope: () => ({ environment: "dev" }), getModels: () => [{ id: "local" }], getRevision: () => 4, onSaved: vi.fn() });
    wizard.open({ agent: { id: "a", definition: { ...formDefinition(form), onboarding: form } } });
    await wizard.change({ name: "name", value: "Scout Two" });
    expect(drafts.read("dev", "a")).toMatchObject({ text: "Pending task", pendingId: "pending-1", intent: "task" });
    expect(drafts.read("dev", "a:onboarding").onboarding).toContain("Scout Two");
    await wizard.submit();
    expect(client.updateAgent).toHaveBeenCalledTimes(1);
    expect(drafts.read("dev", "a").pendingId).toBe("pending-1");
    expect(drafts.read("dev", "a:onboarding").onboarding).toBeUndefined();
  });
  test("provider groups distinguish duplicate models on create and retain the exact saved profile on edit", async () => {
    const models = [
      { id: "local-ea", label: "Qwen", provider: "llamacpp", providerId: "studio" },
      { id: "cloud", label: "Qwen", provider: "openai", providerId: "api" },
      { id: "local-super", label: "Qwen", provider: "llamacpp", providerId: "studio" },
      { id: "remote", label: "Qwen", provider: "llamacpp", providerId: "server" },
      { id: "old", name: "Older catalog name" },
    ];
    const form = draft();
    const client = { previewAgentAuthoring,
      createAgent: vi.fn(async () => ({ id: "scout" })),
      updateAgent: vi.fn(async () => ({ id: "scout" })),
    };
    let markup = "";
    const view = { query: () => null, wizard: (state: unknown) => { markup = state ? renderAgentOnboarding(state) : ""; } };
    const wizard = createAgentWizard({
      client, view, drafts: createAgentDrafts(storage()), getModels: () => models,
      getScope: () => ({ environment: "dev" }), getRevision: () => 5, onSaved: vi.fn(),
    });
    wizard.open();
    await wizard.choose("role", form.role); await wizard.submit();
    await wizard.choose("outputs", form.outputs[0]); await wizard.submit();
    await wizard.submit();

    const groups = Array.from(markup.matchAll(/<fieldset[^>]*><legend>([^<]*)<\/legend>(.*?)<\/fieldset>/gs), (match) => ({
      provider: match[1], options: Array.from(match[2]!.matchAll(/data-value="([^"]*)" aria-pressed="(true|false)">([^<]*)<\/button>/g), (option) => [option[1], option[3]]),
    }));
    expect(groups).toEqual([
      { provider: "llama.cpp · studio", options: [["local-ea", "Qwen · local-ea"], ["local-super", "Qwen · local-super"]] },
      { provider: "OpenAI", options: [["cloud", "Qwen"]] },
      { provider: "llama.cpp · server", options: [["remote", "Qwen"]] },
      { provider: "Other models", options: [["old", "Older catalog name"]] },
    ]);
    expect(markup).not.toMatch(/data-agent-choice="modelProfileId"[^>]*aria-pressed="true"/);
    await wizard.choose("modelProfileId", "local-super"); await wizard.submit();
    expect(client.createAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ authoring: expect.objectContaining({ modelProfileId: "local-super" }) }), "dev");

    const definition = { ...formDefinition(form), modelProfileId: "local-super" };
    const detail = { agent: { id: "scout", definition } };
    wizard.open(detail);
    expect(markup).toContain('data-value="local-super" aria-pressed="true">Qwen · local-super');
    await wizard.submit();
    expect(client.updateAgent).toHaveBeenLastCalledWith("scout", expect.objectContaining({ authoring: expect.objectContaining({ name: definition.name, modelProfileId: definition.modelProfileId }) }), "dev");
    wizard.open(detail);
    await wizard.choose("modelProfileId", "cloud"); await wizard.submit();
    expect(client.updateAgent).toHaveBeenLastCalledWith("scout", expect.objectContaining({ authoring: expect.objectContaining({ name: definition.name, modelProfileId: "cloud" }) }), "dev");
  });
  test("scheduled work still requires future timing, a valid interval and a finite count", () => {
    const form = { title: "Watch prices", text: "Find current monitor deals", startAt: "2030-01-02T10:00", frequency: "daily", maxOccurrences: 4 };
    const now = Date.parse("2030-01-01T00:00Z");
    expect(validateAgentScheduleForm(form, now)).toBe("");
    expect(validateAgentScheduleForm({ ...form, frequency: "unknown" }, now)).toMatch(/how often/);
    expect(validateAgentScheduleForm({ ...form, startAt: "2020-01-01" }, now)).toMatch(/future/);
    expect(validateAgentScheduleForm({ ...form, maxOccurrences: Infinity }, now)).toMatch(/occurrences/);
    expect(validateAgentScheduleForm({ ...form, maxOccurrences: 1001 }, now)).toMatch(/occurrences/);
  });
  test("uncertain schedule creation retains its draft and stable id before explicit retry", async () => {
    const saved = storage(), drafts = createAgentDrafts(saved), create = vi.fn(async (_agent: string, _input: any, _environment: string): Promise<any> => ({}));
    create.mockRejectedValueOnce(new Error("Connection lost"));
    const controller = createAgentSchedules({ client: { listAgentSchedules: vi.fn(async () => ({ schedules: [] })), createAgentSchedule: create }, drafts, view: { schedules: vi.fn() }, getScope: () => ({ environment: "dev", selected: "a" }), viewport: { crypto: { randomUUID: () => "schedule-id" } } });
    await controller.open({ agent: { definition: { name: "Scout" } } });
    await controller.click({ dataset: { scheduleAction: "new" } });
    for (const [name, value] of Object.entries({ title: "Watch prices", text: "Compare monitors", startAt: "2035-01-01T10:00" })) await controller.change({ name: `schedule:${name}`, value });
    await controller.save();
    expect(drafts.read("dev", "a:schedule").onboarding).toContain("schedule-id");
    await controller.save();
    expect(create.mock.calls.map((call) => call[1].id)).toEqual(["schedule-id", "schedule-id"]);
    expect(create.mock.calls[0]?.[1]).toMatchObject({ intervalMs: null, maxOccurrences: 1 });
    for (const [, input] of create.mock.calls) expect(input).not.toHaveProperty("limits");
    expect(create.mock.calls[0]?.[1]).not.toHaveProperty("agentId");
    expect(drafts.read("dev", "a:schedule").onboarding).toBeUndefined();
  });
});

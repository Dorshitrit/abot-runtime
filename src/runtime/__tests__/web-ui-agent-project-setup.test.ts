import { expect, test, vi } from "vitest";
import { createAgentRequests } from "../../web-ui/app/services/runtime-web-client/agents.js";
// @ts-expect-error Browser-only module.
import { createAgentWizard } from "../../web-ui/app/components/agents/wizard-controller.js";
// @ts-expect-error Browser-only module.
import { renderAgentOnboarding } from "../../web-ui/app/components/agents/onboarding.js";
// @ts-expect-error Browser-only module.
import { renderAgentProjectSelector } from "../../web-ui/app/components/agents/project-selector.js";
import { previewAgentAuthoring } from "./support/agent-authoring-form-fixture.js";

const projects = [
  { id: "one", name: "Research <local>", directory: "/private/user/notes" },
  { id: "two", name: "Drafts", directory: "/private/user/work" },
];
const saved = {
  name: "Research", modelProfileId: "local", icon: "pebbles-blue", toolPermissionMode: "ask",
  onboarding: { role: "research", outputs: ["summaries"], notes: "" }, projectId: "one",
};

function fixture() {
  const listProjects = vi.fn(async (_environment: string) => ({ projects }));
  const updateAgent = vi.fn(async (_id: string, _input: unknown, _environment: string) => ({ id: "a" }));
  const createAgent = vi.fn(async (_input: unknown, _environment: string) => ({ id: "a" }));
  const drafts = new Map<string, object>();
  let markup = "";
  const wizard = createAgentWizard({
    client: { previewAgentAuthoring, listProjects, updateAgent, createAgent },
    drafts: {
      read: (_env: string, key: string) => drafts.get(key) ?? {},
      write: async (_env: string, key: string, value: object) => { drafts.set(key, value); },
    },
    view: { query: () => null, wizard: (state: unknown) => { markup = state ? renderAgentOnboarding(state) : ""; } },
    getScope: () => ({ environment: "local one" }), getRevision: () => 9,
    getModels: () => [{ id: "local" }], onSaved: vi.fn(),
  });
  const open = (definition: object = saved, revision = 4) => wizard.open({ agent: { id: "a", definition, revision } });
  return { wizard, open, listProjects, updateAgent, createAgent, drafts, markup: () => markup };
}

test("the project selection is explicit, survives a draft, and sends only its registered ID", async () => {
  const f = fixture();
  await f.wizard.open();
  await f.wizard.choose("role", "research");
  await f.wizard.submit();
  await f.wizard.choose("outputs", "summaries");
  await f.wizard.submit();
  await f.wizard.submit();
  await f.wizard.choose("modelProfileId", "local");
  expect(f.listProjects).toHaveBeenCalledExactlyOnceWith("local one");
  expect(f.markup()).toContain("Research &lt;local&gt;");
  await f.wizard.change({ name: "projectId", value: "two" });
  f.wizard.close();
  await f.wizard.open();
  for (let i = 0; i < 3; i++) await f.wizard.submit();
  expect(f.markup()).toContain('value="two" selected');
  await f.wizard.submit();
  const input = f.createAgent.mock.calls[0]![0];
  expect(input).toMatchObject({ authoring: { projectId: "two" } });
  expect(input).not.toHaveProperty("authoring.onboarding.projectId");
  expect(JSON.stringify(input)).not.toContain("/private");
});

test("a failed catalog fetch does not unbind a workspace when renaming an agent", async () => {
  const f = fixture();
  f.listProjects.mockRejectedValueOnce(new Error("offline"));
  await f.open();
  expect(f.markup()).toContain('select name="projectId" disabled');
  await f.wizard.change({ name: "name", value: "Scout" });
  await f.wizard.submit();
  expect(f.updateAgent.mock.calls[0]![1]).not.toHaveProperty("authoring.projectId");
});

test("a pending unlink draft cannot detach a project when the picker is unavailable", async () => {
  const f = fixture();
  await f.open();
  await f.wizard.change({ name: "projectId", value: "" });
  f.wizard.close();
  f.listProjects.mockRejectedValueOnce(new Error("offline"));
  await f.open();
  await f.wizard.submit();
  expect(f.updateAgent).not.toHaveBeenCalled();
  f.wizard.close();
  await f.open();
  await f.wizard.submit();
  expect(f.updateAgent.mock.calls[0]![1]).toMatchObject({ authoring: { projectId: null } });
});

test("disconnecting a missing project on a manual agent retains the exact raw prompt", async () => {
  const f = fixture();
  const basePrompt = "Keep the original. ".repeat(185);
  await f.open({ ...saved, projectId: "gone", onboarding: undefined, basePrompt });
  expect(f.markup()).toContain('value="gone" selected disabled');
  await f.wizard.change({ name: "projectId", value: "" });
  await f.wizard.submit();
  expect(f.updateAgent.mock.calls[0]![1]).toMatchObject({ definition: { projectId: null, basePrompt } });
});

test("a concurrent setup confirmation wins over an old wizard and its draft", async () => {
  const f = fixture();
  await f.open();
  await f.wizard.change({ name: "projectId", value: "" });
  f.wizard.observeCatalog([{ id: "a", revision: 5 }]);
  await f.wizard.submit();
  expect(f.updateAgent).not.toHaveBeenCalled();
  f.wizard.close();
  await f.open({ ...saved, projectId: "two", onboarding: { ...saved.onboarding, notes: "Confirmed", workGuidance: true } }, 5);
  expect(f.markup()).toContain('value="two" selected');
  expect(f.markup()).toContain("Confirmed");
  await f.wizard.submit();
  const input = f.updateAgent.mock.calls[0]![1];
  expect(input).not.toHaveProperty("authoring.projectId");
  expect(input).toMatchObject({ authoring: { onboarding: { notes: "Confirmed" } } });
});

test("a newly opened wizard rejects stale agent details during a catalog refresh", async () => {
  const f = fixture();
  f.wizard.observeCatalog([{ id: "a", revision: 5 }]);
  await f.open(saved, 4);
  await f.wizard.submit();
  expect(f.updateAgent).not.toHaveBeenCalled();
});

test("late project responses cannot overwrite another agent’s selection", async () => {
  const f = fixture();
  let finish!: () => void;
  f.listProjects.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ projects: [] }); }));
  const first = f.open();
  f.wizard.close();
  await f.wizard.open({ agent: { id: "b", definition: { ...saved, projectId: "two" } } });
  finish();
  await first;
  expect(f.markup()).toContain('value="two" selected');
});

test("identical project names are distinguishable and never interpreted as HTML", () => {
  const html = renderAgentProjectSelector({ projects: projects.map(project => ({ ...project, name: "<work>" })) });
  expect(html).not.toContain("<work>");
  for (const project of projects) expect(html).toContain(project.directory);
});

test("suggestion and explicit confirmation use the scoped local setup endpoints", async () => {
  const requestApi = vi.fn(async (_path: string, _options?: RequestInit) => ({}));
  const api = createAgentRequests({ requestApi, getConfig: () => ({ backend: "runtime" }), getEnvironmentId: () => "other" });
  const proposal = { expectedAgentRevision: 3, preferences: "Weekly", draft: "Notes", projectSelected: false };
  const confirm = { action: "confirm" as const, expectedAgentRevision: 3, guidance: "Approved", projectId: null };
  await api.suggestAgentSetup("agent/id", proposal, "local one");
  await api.finishAgentSetup("agent/id", confirm, "local one");
  expect(requestApi.mock.calls).toEqual([
    ["/agents/agent%2Fid/setup/suggest?environment=local%20one", { method: "POST", body: JSON.stringify(proposal) }],
    ["/agents/agent%2Fid/setup/finish?environment=local%20one", { method: "POST", body: JSON.stringify(confirm) }],
  ]);
});

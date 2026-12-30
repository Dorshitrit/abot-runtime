import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module.
import { createAgentChatSetup } from "../../web-ui/app/components/agents/chat-setup-controller.js";
// @ts-expect-error Browser-only module.
import { renderAgentConversation } from "../../web-ui/app/components/agents/conversation.js";

function idleAgent() {
  return {
    status: "idle", agent: {
      id: "scout", status: "active", revision: 5,
      definition: { name: "Research <team>", onboarding: { role: "research", notes: "" } },
    },
  };
}

function fixture() {
  const project = { innerHTML: "" };
  const root = {
    hidden: true, innerHTML: "", scrollTop: 0, contains: (target: { owner: unknown }) => target.owner === root,
    replaceChildren() { this.innerHTML = ""; },
    querySelector: (selector: string) => selector === "[data-setup-project]" ? project : null,
  };
  const client = {
    suggestAgentSetup: vi.fn(async () => ({ suggestion: "Compare </textarea><img> sources." })),
    listProjects: vi.fn(async () => ({ projects: [{ id: "p", name: "Library" }] })),
    finishAgentSetup: vi.fn(async () => ({ revision: 26 })),
  };
  const saved = vi.fn(), scope = { selected: "scout", environment: "dev" };
  let current = true;
  const setup = createAgentChatSetup({ root, scope, client, isCurrent: () => current, onSaved: saved });
  return {
    root, client, saved, project, sync: setup.sync, close: () => { current = false; },
    click: (action: string, owner: unknown = root) => setup.click({ dataset: { agentSetup: action }, owner }),
    type: (name: string, value: string) => setup.change({ name, value }),
  };
}

test("setup is opt-in, separate from ordinary messages and proposed only to eligible agents", () => {
  const h = fixture(), detail = idleAgent(), { agent } = detail;
  const withChoices = (onboarding: object | undefined) => ({ ...detail, agent: { ...agent, definition: { onboarding } } });
  expect(renderAgentConversation()).toMatch(/data-agents-chat-setup[^>]+hidden/);
  for (const omitted of [
    { ...detail, agent: { ...agent, id: "abot" } }, { ...detail, agent: { ...agent, status: "archived" } },
    { ...detail, isDeleting: true }, { ...detail, setupAvailable: false }, withChoices(undefined), withChoices({ role: "custom" }),
    withChoices({ notes: "Keep my instructions" }), withChoices({ setupSkipped: true }),
    ...["working", "thinking", "awaiting_approval", "awaiting_user_decision"].map(status => ({ ...detail, status })),
  ]) {
    h.sync(omitted);
    expect(h.root.hidden).toBe(true);
  }
  h.sync(detail);
  expect(h.root.hidden).toBe(false);
  expect(h.root.innerHTML).toContain("Research &lt;team&gt;");
  expect(h.root.innerHTML).toContain("research and comparisons");
  expect(h.client.listProjects).not.toHaveBeenCalled();
  expect(h.client.suggestAgentSetup).not.toHaveBeenCalled();
  expect(h.client.finishAgentSetup).not.toHaveBeenCalled();
});

test("a suggestion is editable across polls and refinement, saved only on confirmation", async () => {
  const h = fixture(), d = idleAgent();
  h.sync(d);
  await h.click("suggest");
  expect(h.client.suggestAgentSetup).toHaveBeenCalledExactlyOnceWith("scout", { expectedAgentRevision: 5, projectSelected: false }, "dev");
  expect(h.root.innerHTML).toContain("&lt;/textarea&gt;&lt;img&gt;");
  expect(h.root.innerHTML).not.toContain("<img>");
  expect(h.project.innerHTML).toContain("Library");
  h.type("guidance", "Use recent sources");
  h.type("preferences", "Only primary sources");
  h.type("projectId", "p");
  h.sync(d);
  await h.click("confirm");
  expect(h.client.finishAgentSetup).not.toHaveBeenCalled();
  await h.click("suggest");
  expect(h.client.suggestAgentSetup).toHaveBeenLastCalledWith("scout", {
    expectedAgentRevision: 5, preferences: "Only primary sources", draft: "Use recent sources", projectSelected: true,
  }, "dev");
  expect(h.client.finishAgentSetup).not.toHaveBeenCalled();
  h.type("guidance", "Use primary sources");
  await h.click("collapse"); await h.click("open");
  expect(h.root.innerHTML).toContain("Use primary sources");
  await h.click("confirm");
  expect(h.client.finishAgentSetup).toHaveBeenCalledExactlyOnceWith("scout", {
    action: "confirm", expectedAgentRevision: 5, guidance: "Use primary sources", projectId: "p",
  }, "dev");
  expect(h.saved).toHaveBeenCalledOnce();
  h.sync(d);
  expect(h.root.hidden).toBe(true);
});

test("skip is explicit, scoped, and survives the next poll without saving instructions", async () => {
  const h = fixture();
  h.sync(idleAgent());
  await h.click("skip", {});
  expect(h.client.finishAgentSetup).not.toHaveBeenCalled();
  await Promise.all([h.click("skip"), h.click("skip")]);
  expect(h.client.finishAgentSetup).toHaveBeenCalledExactlyOnceWith("scout", { expectedAgentRevision: 5, action: "skip" }, "dev");
  expect(h.client.suggestAgentSetup).not.toHaveBeenCalled();
  expect(h.saved).toHaveBeenCalledOnce();
  h.sync(idleAgent());
  expect(h.root.hidden).toBe(true);
});

test("manual instructions work offline from the provider, and a missing assigned project must be cleared explicitly", async () => {
  const h = fixture(), d = idleAgent();
  h.sync({ ...d, agent: { ...d.agent, definition: { ...d.agent.definition, projectId: "missing" } } });
  await h.click("open");
  h.type("guidance", "Maintain a list");
  await h.click("confirm");
  expect(h.client.finishAgentSetup).not.toHaveBeenCalled();
  h.type("projectId", "");
  await h.click("confirm");
  expect(h.client.finishAgentSetup).toHaveBeenCalledWith("scout", {
    expectedAgentRevision: 5, guidance: "Maintain a list", projectId: null, action: "confirm",
  }, "dev");
  expect(h.client.suggestAgentSetup).not.toHaveBeenCalled();
});

test("failed suggestion leaves manual setup available and confirmation failure never reports success", async () => {
  const h = fixture();
  h.client.suggestAgentSetup.mockRejectedValueOnce(new Error("provider_error"));
  h.client.finishAgentSetup.mockRejectedValueOnce(new Error("conflict"));
  h.sync(idleAgent());
  await h.click("suggest");
  expect(h.root.innerHTML).toContain("write one");
  h.type("guidance", "Keep this text");
  await h.click("confirm");
  expect(h.root.innerHTML).toContain("Keep this text");
  expect(h.saved).not.toHaveBeenCalled();
  expect(h.root.hidden).toBe(false);
});

test.each(["revision", "window"])("a late suggestion cannot replace a new %s", async change => {
  const h = fixture(), d = idleAgent();
  let resolve!: (value: { suggestion: string }) => void;
  h.client.suggestAgentSetup.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  h.sync(d);
  const waiting = h.click("suggest");
  if (change === "window") h.close();
  else h.sync({ ...d, agent: { ...d.agent, revision: 6 } });
  resolve({ suggestion: "Old draft" });
  await waiting;
  expect(h.root.innerHTML).not.toContain("Old draft");
  expect(h.client.listProjects).not.toHaveBeenCalled();
  expect(h.client.finishAgentSetup).not.toHaveBeenCalled();
});
test("a configured project supplies only its presence and skip interrupts a pending suggestion", async () => {
  const h = fixture(), d = idleAgent();
  let release!: (value: { suggestion: string }) => void;
  h.client.suggestAgentSetup.mockReturnValueOnce(new Promise(done => { release = done; }));
  h.sync({ ...d, agent: { ...d.agent, definition: { ...d.agent.definition, projectId: "p" } } });
  const waiting = h.click("suggest");
  expect(h.client.suggestAgentSetup).toHaveBeenCalledExactlyOnceWith("scout", { expectedAgentRevision: 5, projectSelected: true }, "dev");
  expect(h.root.innerHTML).toContain("Skip setup");
  await h.click("skip");
  release({ suggestion: "Late suggestion" });
  await waiting;
  expect(h.root.hidden).toBe(true);
  expect(h.saved).toHaveBeenCalledOnce();
  expect(h.client.listProjects).not.toHaveBeenCalled();
});

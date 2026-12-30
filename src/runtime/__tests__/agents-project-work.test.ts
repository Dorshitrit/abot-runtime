import { rename, symlink } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vitest";
import type { RuntimeRequestHandler } from "../composition.js";
import type { SessionStore } from "../ports.js";
import { createFileSessionStore } from "../adapters/file-session-store.js";
import { resolveAgentProject } from "../agents/agent-project.js";
import type { AgentDefinition, AgentOnboarding } from "../agents/agent-records.js";
import { createAgentApplication } from "../agents/application-service.js";
import { projectAgentContext } from "../agents/context-projection.js";
import { createOrdinaryAgentSessionPort } from "../agents/ordinary-session-port.js";
import { routingTargets } from "../agents/routing-targets.js";
import { reduceAgentCommand } from "../agents/state-reducer.js";
import { readAgentState } from "../agents/state-validation.js";
import { agentWorkspaceHash } from "../agents/workspace-validation.js";
import { createRuntimeProjectService } from "../projects/service.js";
import { agentApplicationFixture, disposeAgentApplicationFixtures, trackAgentApplication } from "./support/agents-application-fixture.js";

afterEach(disposeAgentApplicationFixtures);

const guidance = "Keep drafts in the review file.";
const onboarding: AgentOnboarding = {
  role: "writing", outputs: ["drafts"], style: "concise", asks: ["unclear"], updates: "needed",
  custom: "", notes: guidance, color: "sand", workGuidance: true,
};

const replay: SessionStore["getRequestReplayById"] = async (requestId, _after, sessionId) => {
  if (!sessionId) throw new Error("Missing session binding");
  const identity = { requestId, sessionId, generation: "generated", invocationId: "call" };
  return { ...identity, events: [
    { ...identity, name: "context.window.snapshot", admissionOutcome: "accepted" },
    { ...identity, name: "context.window.provider_usage", measurement: "actual", source: "provider_reported", totalTokens: 4 },
    { ...identity, type: "completed", seqNo: 3 },
  ], finalState: { status: "completed", output: "Draft completed.", completedAt: 1 } };
};

async function fixture(policy: AgentDefinition["executionPolicy"] = "supervisor-worker-v1", durableLedger = false) {
  const f = await agentApplicationFixture({ policy });
  // Use the real reducer without a filesystem lock per management turn for multi-turn tests.
  // Project registration and session persistence always use the actual on-disk stores.
  if (!durableLedger) {
    let ledger = await f.store.read();
    vi.spyOn(f.store, "read").mockImplementation(async () => readAgentState(ledger));
    vi.spyOn(f.store, "commitApplication").mockImplementation(async command => {
      ledger = reduceAgentCommand(ledger, command, new Date().toISOString());
      return readAgentState(ledger);
    });
    vi.spyOn(f.store, "admitMessage").mockImplementation(async command => {
      const before = ledger.revision;
      const state = await f.store.commitApplication(command);
      return { state, changed: state.revision !== before };
    });
  }
  const authored = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async input => {
    if (typeof input.format === "object" && input.format.name === "persistent_agent_route_v1" &&
      JSON.stringify(input.format.schema).includes('"needsContext"')) {
      const decision = {action:"new_session", needsContext:false, publicUpdate:"I will work on the draft."};
      return {text:JSON.stringify({decision}), meta:{usage:{inputTokens:6, outputTokens:4, totalTokens:10}}};
    }
    return authored(input);
  });
  const { config } = f.dependencies;
  const sessions = createFileSessionStore({ sessionsDir: config.paths.sessionsDir });
  const projects = createRuntimeProjectService(config, sessions);
  const project = await projects.create({ name: "Writing", directory: config.paths.workspaceDir });
  const handle = vi.fn<RuntimeRequestHandler["handle"]>(async () => {});
  const decide = vi.fn(async () => ({ accepted: true as const }));
  const work = createOrdinaryAgentSessionPort({
    sessions: { ...sessions, getRequestReplayById: replay },
    requests: { handle, approvalControls: { list: async () => [], decide, subscribeEvents: () => () => {}, attach: async () => {} } },
    resolveProject: id => resolveAgentProject(config.paths.runtimeDir, id),
  });
  const app = trackAgentApplication(createAgentApplication({ ...f.dependencies, work }));
  const definition = (await app.detail("agent-a")).agent.definition;
  const configure = (changes: Partial<AgentDefinition>) => f.store.commitApplication({
    kind: "update_definition", agentId: "agent-a", definition: { ...definition, ...changes },
  });
  await configure({ projectId: project.id, onboarding });
  const send = async (messageId: string, intent: "task" | "auto" = "auto") => {
    await app.send("agent-a", { messageId, text: "Review " + messageId, intent });
    await app.whenIdle();
    return app.detail("agent-a");
  };
  return { ...f, app, sessions, projects, project, handle, decide, work, configure, send };
}

test.each(["supervisor-worker-v1", "execution-agent-v1"] as const)(
  "%s binds independent work sessions to one project without sending host paths or changing permissions", async policy => {
    const f = await fixture(policy);
    await f.send("draft");
    const detail = await f.send("appendix");
    expect(detail.mission?.status).toBe("completed");
    expect(detail.attempts.map(entry => entry.request.assignment)).toEqual(["Review draft", "Review appendix"]);
    expect(new Set(detail.sessions.map(session => session.sessionId)).size).toBe(2);
    expect(f.handle).toHaveBeenCalledTimes(2);
    for (const [index, { request, fingerprint }] of detail.attempts.entries()) {
      const session = await f.sessions.getSessionById(request.sessionId);
      expect(session?.project).toEqual({ id: f.project.id, name: f.project.name, directory: f.project.directory });
      expect(session?.toolPermissionMode).toBe("ask");
      expect(request).toMatchObject({ projectId: f.project.id, workGuidance: guidance });
      expect(request.assignment).not.toContain(guidance);
      expect(fingerprint).toBe(agentWorkspaceHash(request));
      const message = f.handle.mock.calls[index]![1];
      expect(message).toMatchObject({ sessionId: request.sessionId, toolPermissionMode: "ask" });
      expect(message.text?.split(guidance)).toHaveLength(2);
      expect(message.text?.endsWith(request.assignment)).toBe(true);
      expect(JSON.stringify(message)).not.toContain(f.project.directory);
      expect(JSON.stringify(request)).not.toContain(f.project.directory);
    }
  });

test("a project change or detachment hides older session targets without retargeting their stored files", async () => {
  const f = await fixture();
  const first = (await f.send("first")).attempts[0]!;
  const state = await f.store.read();
  const targets = () => f.store.read().then(s => routingTargets(s, "agent-a", []).sessions);
  expect(await targets()).toMatchObject([{ sessionId: first.request.sessionId }]);
  await f.configure({ projectId: f.project.id, onboarding: { ...onboarding, notes:"Use the new review file." } });
  expect(await targets()).toEqual([]);
  const next = await f.projects.create({ directory: f.dependencies.config.paths.compiledDir, name: "Other" });
  const { workGuidance: _, ...privateNotes } = onboarding;
  await f.configure({ projectId: next.id, onboarding: privateNotes });
  expect(await targets()).toEqual([]);
  const second = (await f.send("second")).attempts[1]!;
  expect(second.request.projectId).toBe(next.id);
  expect(second.request).not.toHaveProperty("workGuidance");
  expect(f.handle.mock.calls[1]![1].text).toBe(second.request.assignment);
  expect(await targets()).toMatchObject([{ sessionId: second.request.sessionId }]);
  await f.configure({});
  expect(await targets()).toEqual([]);
  const current = await f.store.read();
  const messages = projectAgentContext({state:current, agentId:"agent-a", missionId:second.missionId, instructions:"Read.",
    readSessionId:first.request.sessionId, plan: { ...state.responsibility.at(-1)!.plan, evidenceIds:[first.id] }});
  const capsule = JSON.parse(messages.find(m => m.content.startsWith('{"kind":"agent_context_v1"'))!.content);
  expect(capsule.evidence).toEqual([]);
  expect((await f.sessions.getSessionById(first.request.sessionId))?.project?.id).toBe(f.project.id);
  const last = (await f.send("third")).attempts.at(-1)!;
  expect(last.request).not.toHaveProperty("projectId");
  expect((await f.sessions.getSessionById(last.request.sessionId))?.project).toBeUndefined();
  await f.configure({ onboarding });
  expect(await targets()).toMatchObject([{ sessionId: last.request.sessionId }]);
});

test("a removed project cannot fall back, reacquire the same folder or approve pending execution", async () => {
  const f = await fixture();
  const original = (await f.send("first")).attempts[0]!.request;
  await f.projects.delete(f.project.id);
  const replacement = await f.projects.create({ directory: f.project.directory });
  expect(replacement.id).not.toBe(f.project.id);
  for (const projectId of [f.project.id, replacement.id, undefined]) {
    const result = await f.work.run({ ...original, projectId }, new AbortController().signal);
    expect(result).toMatchObject({ status:"failed", error:"agents_project_unavailable", receiptId:null });
  }
  const approval = { approvalId: "pending", approved: true };
  await expect(f.work.decideApproval(original, approval)).rejects.toThrow("agents_project_unavailable");
  expect(f.decide).not.toHaveBeenCalled();
  await f.work.decideApproval(original, { ...approval, approved: false });
  expect(f.decide).toHaveBeenCalledOnce();
  const detail = await f.send("missing");
  expect(detail.mission?.status).toBe("exhausted");
  expect(detail.messages.at(-1)?.text).toContain("selected project is unavailable");
  expect(detail.attempts.at(-1)?.result).toMatchObject({ status: "failed", usage: {modelCalls:0, totalTokens:0} });
  expect(f.handle).toHaveBeenCalledOnce();
  expect(await f.sessions.getAllSessions()).toHaveLength(1);
});

test("a moved or redirected directory cannot redirect an existing project session", async () => {
  const f = await fixture();
  const request = (await f.send("first")).attempts[0]!.request;
  const path = f.project.directory;
  await rename(path, path + "-old");
  const run = () => f.work.run(request, new AbortController().signal);
  expect(await run()).toMatchObject({ error:"agents_project_unavailable" });
  await symlink(f.dependencies.config.paths.sessionsDir, path, "junction");
  expect(await run()).toMatchObject({ error:"agents_project_unavailable" });
  expect(f.handle).toHaveBeenCalledOnce();
});

test("a changed project or guidance cannot pass current revision checks even with a fresh fingerprint", async () => {
  const f = await fixture("supervisor-worker-v1", true);
  await f.send("draft", "task");
  const state = await f.store.read();
  const attempt = state.attempts[0]!;
  expect(attempt.request.workGuidance).toBe(guidance);
  expect(f.handle.mock.calls[0]![1].text).toContain(guidance);
  for (const fields of [{projectId: "other"}, {projectId: "../other"}, {workGuidance:"changed"}, {workGuidance:" "}, {workGuidance:"a".repeat(2001)}]) {
    const request = { ...attempt.request, ...fields };
    const changed = { ...attempt, request, fingerprint:agentWorkspaceHash(request) };
    expect(() => readAgentState({ ...state, attempts:[changed] })).toThrow("agents_record_invalid");
  }
});

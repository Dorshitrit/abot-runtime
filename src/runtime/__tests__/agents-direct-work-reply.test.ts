import { afterEach, expect, test } from "vitest";
import { dispatchAgentWork } from "../agents/application-dispatch.js";
import { captureAgentDecisionConfiguration } from "../agents/decision-configuration.js";
import { DIRECT_WORK_REASON, directWorkReplyCommand } from "../agents/direct-work-reply.js";
import { agentApplicationFixture, completedAgentWork, disposeAgentApplicationFixtures } from "./support/agents-application-fixture.js";
import { agentMissionLimits } from "./support/agents-foundation-fixture.js";

afterEach(disposeAgentApplicationFixtures, 20_000);

type Fixture = Awaited<ReturnType<typeof agentApplicationFixture>>;
async function settledWork(f: Fixture, sessionId: string | null = null, assignment?: string) {
  const agentId = "agent-a";
  const missionId = sessionId ? "follow-up" : "initial";
  const text = sessionId ? "What about the smaller version?" : "Compare the two models.";
  const opened = await f.store.commitApplication({ kind: "open_agent_turn", agentId, missionId,
    messageId: "request-" + missionId, text, intent: "auto", limits: agentMissionLimits(), source: null });
  const agent = opened.agents[0]!;
  const configuration = captureAgentDecisionConfiguration(agent.definition, f.dependencies.config)!;
  const invocationId = "decision-" + missionId;
  const stage = configuration.policy.id === "supervisor-worker-v1" ? "selection" : "assessment_and_selection";
  await f.store.commitApplication({ kind: "reserve_invocation", agentId, missionId, invocationId, configuration,
    agentRevision: agent.revision, missionRevision: 1, stage, reservedTokens: 100 });
  await f.store.commitApplication({ kind: "settle_invocation", agentId, invocationId, usage: { totalTokens: 7, cost: { kind: "unknown" } } });
  const selected = await f.store.commitApplication({ kind: "record_agent_plan", agentId, missionId, invocationId, traceId: "plan-" + missionId,
    plan: { action: sessionId ? "continue_session" : "start_session", reason: DIRECT_WORK_REASON, sessionId,
      recipientAgentId: null, evidenceIds: [], metCriteriaIds: [] } });
  const trace = selected.responsibility.at(-1)!;
  expect(trace.accepted).toBe(true);
  await dispatchAgentWork(f.dependencies, trace, assignment ?? text, new AbortController().signal);
  const state = await f.store.read();
  const mission = state.missions.at(-1)!;
  const attempt = state.attempts.at(-1)!;
  return { state, mission, attempt, command: directWorkReplyCommand(state, mission, attempt) };
}

test.each(["supervisor-worker-v1", "execution-agent-v1"] as const)("direct %s replies survive reopening and repeat claims without re-execution", async policy => {
  const original = "Partial answer. One detail is unverified.\n" + "🌎".repeat(36_000);
  const f = await agentApplicationFixture({ policy, result: { ...completedAgentWork, output: original } });
  const initial = await settledWork(f);
  expect(initial.command?.attemptId).toBe(initial.attempt.id);
  const delivered = await f.store.commitApplication(initial.command!);
  expect(delivered.missions[0]).toMatchObject({ status: "completed", waitingReason: null, usage: initial.mission.usage });
  expect(delivered.responsibility).toEqual(initial.state.responsibility);
  expect(delivered.responsibility[0]?.plan.metCriteriaIds).toEqual([]);
  await f.store.commitApplication(initial.command!);
  await f.app.recover();
  expect((await f.store.read()).revision).toBe(delivered.revision);
  expect((await f.app.detail("agent-a")).recovery.recordedWorkDelivery).toBeUndefined();
  const next = await settledWork(f, initial.attempt.request.sessionId);
  expect(next.command?.attemptId).toBe(next.attempt.id);
  const privateHistory = next.state.messages.map(message => message.id === "request-initial"
    ? { ...message, role: "abot" as const } : message);
  expect(directWorkReplyCommand({ ...next.state, messages: privateHistory }, next.mission, next.attempt)).toBeUndefined();
  await f.store.commitApplication(next.command!);
  const reopened = await f.store.read();
  expect(reopened.missions.map(entry => entry.status)).toEqual(["completed", "completed"]);
  expect(reopened.messages.filter(entry => entry.purpose === "reply").map(entry => entry.text)).toEqual([original, original]);
  expect(f.createSession).toHaveBeenCalledTimes(1);
  expect(f.run).toHaveBeenCalledTimes(2);
  expect(f.invoke).not.toHaveBeenCalled();
});

test("a direct plan marker cannot authorize a rewritten assignment or a new user instruction", async () => {
  const rewritten = await agentApplicationFixture();
  const altered = await settledWork(rewritten, null, "Compare the two models. Include a private hint.");
  expect(altered.command).toBeUndefined();
  const f = await agentApplicationFixture();
  const { mission, command } = await settledWork(f);
  const changed = await f.store.commitApplication({ kind: "append_agent_message", agentId: mission.agentId, missionId: mission.id,
    messageId: "update", role: "user", purpose: "clarification", text: "Change the second model." });
  expect(await f.store.commitApplication(command!)).toEqual(changed);
});

test("the reducer rechecks the exact active mission, owner and attempt", async () => {
  const f = await agentApplicationFixture();
  const { state, mission, attempt, command } = await settledWork(f);
  const exceeded = {...mission,usage:{...mission.usage,totalTokens:mission.limits!.maxTotalTokens + 1}};
  expect(directWorkReplyCommand({...state,missions:[exceeded]}, exceeded, attempt)).toBeUndefined();
  expect(directWorkReplyCommand({ ...state, sessions: [] }, mission, attempt)).toBeUndefined();
  expect(directWorkReplyCommand({ ...state, responsibility: [] }, mission, attempt)).toBeUndefined();
  expect(directWorkReplyCommand(state, mission, { ...attempt, result: { ...completedAgentWork, receiptId: "other" } })).toBeUndefined();
  expect(await f.store.commitApplication({ ...command!, attemptId: "other" })).toEqual(state);
  expect(await f.store.commitApplication({ ...command!, missionRevision: 2 })).toEqual(state);
  const paused = await f.store.commitApplication({ kind: "mark_agent_waiting", agentId: mission.agentId,
    missionId: mission.id, reason: "Paused by the user." });
  expect(await f.store.commitApplication(command!)).toEqual(paused);
});

test.each([
  { status: "failed", error: "request_blocked" },
  { status: "cancelled", error: "request_cancelled" },
  { status: "completed", output: null },
  { status: "completed", error: "unverified" },
  { status: "completed", usage: null },
  { status: "completed", receiptId: null },
] as const)("skip direct delivery for %o", async override => {
  const f = await agentApplicationFixture({ result: { ...completedAgentWork, ...override } });
  expect((await settledWork(f)).command).toBeUndefined();
});

test.each(["supervisor-worker-v1", "execution-agent-v1"] as const)("a %s direct request and follow-up each need one management call", async policy => {
  const f = await agentApplicationFixture({ policy });
  for (const [messageId, action, text] of [
    ["initial", "new_session", "Compare the two models."],
    ["more", "continue_work_1", "Include the release dates."],
  ] as const) {
    f.invoke.mockResolvedValueOnce({
      text: JSON.stringify({ decision: { action, needsContext: false, publicUpdate: "I’ll check." } }),
      meta: { usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 } },
    });
    await f.app.send("agent-a", { messageId, text, intent: "auto" });
    await f.app.whenIdle("agent-a");
    const state = await f.store.read();
    expect(state.missions.at(-1)).toMatchObject({ status: "completed", usage: { attempts: 1, modelCalls: 3, totalTokens: 30 } });
    expect(state.messages.at(-1)).toMatchObject({ purpose: "reply", text: completedAgentWork.output });
    expect(state.attempts.at(-1)?.request.assignment).toBe(text);
  }
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.createSession).toHaveBeenCalledTimes(1);
  expect(f.run).toHaveBeenCalledTimes(2);
});

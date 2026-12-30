import { offerAgentRoute } from "../agents/route-decision.js";
import { expect, test } from "vitest";
import { createEmptyAgentState, type AgentRecord, type AgentState } from "../agents/agent-records.js";
import type { AgentPeerSummary } from "../agents/application-contracts.js";
import { routingTargets } from "../agents/routing-targets.js";
import { agentWorkspaceHash } from "../agents/workspace-validation.js";
import { AGENT_FOUNDATION_TIME as at, agentDefinition, agentMissionLimits } from "./support/agents-foundation-fixture.js";

function agent(id: string): AgentRecord {
  return { id, revision: 1, status: "active", createdAt: at, updatedAt: at,
    definition: { ...agentDefinition("Agent " + id), defaultLimits: agentMissionLimits() } };
}

function addWork(state: AgentState, sessionId: string, objective: string, delegated = false): AgentState {
  const id = String(state.attempts.length + 1);
  const agentId = state.agents[0]!.id;
  const missionId = "mission-" + id;
  const existing = state.sessions.some(session => session.sessionId === sessionId);
  const request = { agentId, missionId, sessionId, attemptId: "attempt-" + id, requestId: "request-" + id,
    assignment: "Private execution text and budget", modelProfileId: "fixture-super", toolPermissionMode: "ask" as const };
  const source = delegated ? { agentId: "abot", missionId: "parent-" + id, correlationId: "exchange-" + id } : null;
  const output = "Stored result " + id;
  return {
    ...state,
    missions: [...state.missions, { id: missionId, agentId, revision: 1, status: "completed", objective,
      successCriteria: [], waitingReason: null, limits: agentMissionLimits(), createdAt: at, updatedAt: at,
      usage: { attempts: 1, modelCalls: 1, totalTokens: 20, consecutiveNoProgress: 0, clarificationRounds: 0 } }],
    messages: [...state.messages, { id: "message-" + id, agentId, missionId, role: delegated ? "abot" : "user",
      purpose: "request", source, text: objective, createdAt: at }],
    sessions: existing ? state.sessions : [...state.sessions, { sessionId, agentId, purpose: request.assignment, createdAt: at }],
    attempts: [...state.attempts, { id: request.attemptId, agentId, missionId, agentRevision: 1, missionRevision: 1,
      request, mode: existing ? "continue" : "new", fingerprint: agentWorkspaceHash(request), status: "settled",
      claimId: "claim-" + id, outputHash: agentWorkspaceHash(output), userResolved: false, createdAt: at, updatedAt: at,
      result: { status: "completed", output, error: null, receiptId: "receipt-" + id, usage: { modelCalls: 1, totalTokens: 20 } } }],
  };
}

const owner = agent("writer");
const empty = { ...createEmptyAgentState(), agents: [owner] };
const first = addWork(empty, "first", "Prepare a report");
const other = addWork(first, "second", "Compare prices");

test("orders by last real use across tasks and exposes only first and latest objectives", () => {
  const earlier = addWork(other, "first", "Add an appendix");
  const state = addWork(earlier, "first", "Update the references");
  expect(routingTargets(state, owner.id, []).sessions).toEqual([
    { key: "work_1", sessionId: "first", description: "Prepare a report → Update the references" },
    { key: "work_2", sessionId: "second", description: "Compare prices" },
  ]);
  expect(routingTargets(state, "another", []).sessions).toEqual([]);
});

test("neither a reservation nor a foreign binding creates a continuation", () => {
  const sessions = first.sessions.map(binding => ({ ...binding, agentId: "different" }));
  expect(routingTargets({ ...first, attempts: [] }, owner.id, []).sessions).toEqual([]);
  expect(routingTargets({ ...first, sessions }, owner.id, []).sessions).toEqual([]);
  expect(routingTargets({ ...first, missions: [] }, owner.id, []).sessions).toEqual([]);
  expect(routingTargets({ ...first, deletingAgentIds: [owner.id] }, owner.id, []).sessions).toEqual([]);
});

test("does not fall back to an older success for an unresolved or unmeasured session", () => {
  const state = addWork(other, "first", "Publish the report");
  const latest = state.attempts.at(-1)!;
  const result = latest.result!;
  const unresolved: AgentState["attempts"] = [
    { ...latest, status: "claimed", result: null },
    { ...latest, status: "unknown", result: { ...result, status: "unknown" } },
    { ...latest, userResolved: true },
    { ...latest, result: { ...result, receiptId: null } },
    { ...latest, result: { ...result, usage: null } },
  ];
  for (const entry of unresolved) {
    const attempts = [...other.attempts, entry];
    expect(routingTargets({ ...state, attempts }, owner.id, []).sessions.map(item => item.sessionId)).toEqual(["second"]);
  }
});

test("keeps delegated work distinct from personal sessions even when earlier missions shared a session", () => {
  const delegated = addWork(other, "private", "Peer assignment", true);
  const mixed = addWork(delegated, "first", "Earlier delegated use", true);
  expect(routingTargets(mixed, owner.id, []).sessions.map(entry => entry.sessionId)).toEqual(["second"]);
  const missions = delegated.missions.map(mission => mission.id === "mission-3" ? { ...mission, status: "active" as const } : mission);
  expect(routingTargets({ ...delegated, missions }, owner.id, []).sessions.map(entry => entry.sessionId)).toEqual(["private"]);
});

test("shared project files do not share conversation targets across independent delegated missions", () => {
  const state = addWork(addWork(first, "loan-a", "First request", true), "loan-b", "Next request", true);
  const projectId = "workspace";
  const agents = [{ ...owner, definition: { ...owner.definition, projectId } }];
  const attempts = state.attempts.map(attempt => {
    const request = { ...attempt.request, projectId };
    return { ...attempt, request, fingerprint: agentWorkspaceHash(request) };
  });
  const targets = (active?: string) => {
    const missions = state.missions.map(mission => mission.id === active ? { ...mission, status: "active" as const } : mission);
    return routingTargets({ ...state, missions, agents, attempts }, owner.id, []).sessions.map(item => item.sessionId);
  };
  expect(targets("mission-2")).toEqual(["loan-a"]);
  expect(targets("mission-3")).toEqual(["loan-b"]);
  expect(targets()).toEqual(["first"]);
});

test("bounds and renumbers the eligible session descriptions after filtering", () => {
  let state: AgentState = empty;
  for (let i = 1; i <= 26; i++) state = addWork(state, String(i), "a".repeat(1000));
  const sessions = routingTargets(addWork(state, "27", "Hidden", true), owner.id, []).sessions;
  expect(sessions).toHaveLength(24);
  expect(sessions[0]).toMatchObject({ key: "work_1", sessionId: "26", description: "a".repeat(499) + "…" });
  expect(sessions.at(-1)).toMatchObject({ key: "work_24", sessionId: "3" });
});

function summary(id: string): AgentPeerSummary {
  return { id, name: "Agent " + id, modelProfileId: "fixture-super", purpose: "Check reports", status: "idle" };
}

test("only the coordinator sees permitted peers with capacity, without duplicates or private instructions", () => {
  const coordinator = agent("abot");
  const elevated = agent("elevated");
  const state: AgentState = { ...empty, deletingAgentIds: ["deleting"], agents: [
    coordinator, owner, agent("busy"), agent("deleting"), { ...agent("archived"), status: "archived" },
    { ...agent("unbudgeted"), definition: agentDefinition() },
    { ...elevated, definition: { ...elevated.definition, toolPermissionMode: "full_access" } },
  ] };
  const peers: AgentPeerSummary[] = [
    ...["abot", "deleting", "missing", "elevated", "unbudgeted", "archived"].map(summary),
    { ...summary("busy"), status: "working" }, summary(owner.id), summary(owner.id),
  ];
  expect(routingTargets(state, owner.id, peers).peers).toEqual([]);
  expect(routingTargets(state, coordinator.id, peers).peers).toEqual([
    { key: "peer_1", agentId: "unbudgeted", description: "Research · Check reports" },
    { key: "peer_2", agentId: owner.id, description: "Agent writer · Check reports" },
  ]);
  const missions = first.missions.map(mission => ({ ...mission, status: "active" as const }));
  expect(routingTargets({ ...state, missions }, coordinator.id, peers).peers).toEqual([
    { key: "peer_1", agentId: "unbudgeted", description: "Research · Check reports" },
  ]);
});

test("bounds the available catalogue and retains purpose, notes and output preferences", () => {
  const peers = Array.from({ length: 35 }, (_, index) => ({
    ...summary("specialist-" + index), purpose: "p".repeat(700), notes: "n".repeat(700), preferredOutputs: ["Summaries"],
  }));
  const state = { ...empty, agents: [agent("abot"), ...peers.map(peer => agent(peer.id))] };
  const targets = routingTargets(state, "abot", peers).peers;
  expect(targets).toHaveLength(32);
  expect(targets.at(-1)?.key).toBe("peer_32");
  expect(targets[0]?.description).toContain("… · Summaries · n");
  expect(targets[0]?.description.length).toBeLessThanOrEqual(500);
});

test("resuming a measured mission can report its own settled result without starting work again", () => {
  const mission = {...first.missions[0]!,status:"active" as const,revision:3};
  const state = {...other,missions:[mission,other.missions[1]!]};
  const decision = JSON.stringify({decision:{action:"complete",reason:"Return the saved findings."}});
  const route = offerAgentRoute(state,mission,[],false);
  expect(route.resolve(decision).plan.evidenceIds).toEqual([state.attempts[0]!.id]);
  const noReceipt = {...state,attempts:state.attempts.map(a=>({...a,userResolved:true}))};
  expect(()=>offerAgentRoute(noReceipt,mission,[],false).resolve(decision)).toThrow();
  expect(()=>offerAgentRoute({...state,sessions:[]},mission,[],false).resolve(decision)).toThrow();
});

test("a confirmed unmetered cancellation retains only prior measured results for recall", () => {
  const state = addWork(other, "first", "Find additional sources");
  const last = state.attempts.at(-1)!;
  const stopped = { ...last, result: { ...last.result!, status: "cancelled" as const, usage: null, output: "Stopped." } };
  const snapshot = { ...state, attempts: [...other.attempts, stopped] };
  const mission = { ...state.missions[0]!, id: "next", objective: "Summarize the report" };
  const offered = offerAgentRoute(snapshot, mission, [], true);
  const saved = offered.view.sessions.find(s => s.description === "Prepare a report")!;
  expect(saved).toMatchObject({ recallOnly: true, recallable: true });
  expect(offered.resolve(JSON.stringify({ decision: { action: "recall_" + saved.key } }))).toMatchObject({
    readSessionId: "first", plan: { action: "answer_user", evidenceIds: ["attempt-1"] },
  });
  expect(() => offered.resolve(JSON.stringify({ decision: { action: "continue_" + saved.key,
    publicUpdate: "Checking.", needsContext: false } }))).toThrow("agents_plan_invalid");
  for (const entry of [{ ...stopped, result: { ...stopped.result, receiptId: null } }, { ...stopped, userResolved: true }]) {
    const invalid = { ...snapshot, attempts: [...other.attempts, entry] };
    expect(routingTargets(invalid, owner.id, []).sessions.map(s => s.sessionId)).toEqual(["second"]);
  }
});

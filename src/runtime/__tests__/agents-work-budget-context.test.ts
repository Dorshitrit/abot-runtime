import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createAgentApplication } from "../agents/application-service.js";
import { readAgentState } from "../agents/state-validation.js";
import { AGENT_WORKSPACE_TEXT_LIMIT } from "../agents/workspace-validation.js";
import { agentMissionLimits } from "./support/agents-foundation-fixture.js";
import { agentApplicationFixture, completedAgentWork, disposeAgentApplicationFixtures, trackAgentApplication } from "./support/agents-application-fixture.js";

afterEach(disposeAgentApplicationFixtures, 20_000);

for (const policy of ["execution-agent-v1", "supervisor-worker-v1"] as const) {
  test(`${policy}: interactive work ignores historical limits, remains visible and stops on request`, {timeout:20_000}, async () => {
    const f = await agentApplicationFixture({policy,result:{...completedAgentWork,status:"running",output:null,receiptId:null,usage:null}});
    const inspectUsage = vi.fn(async () => ({modelCalls:100,totalTokens:900_000}));
    const adviseWrapUp = vi.fn(async () => "accepted" as const);
    const app=trackAgentApplication(createAgentApplication({...f.dependencies,work:{...f.dependencies.work,inspectUsage,adviseWrapUp}}));
    const text = "Compare the supplied notes.";
    f.invoke.mockResolvedValueOnce({text:JSON.stringify({decision:{action:"new_session",needsContext:false,
      publicUpdate:"Comparing notes."}}),meta:{usage:{inputTokens:6,outputTokens:4,totalTokens:10}}});
    await app.send("agent-a", {messageId:"task",text,intent:"auto"});
    await app.whenIdle();
    const detail = await app.refresh("agent-a");
    expect(detail.agent.definition.defaultLimits).toBeDefined();
    expect(detail.mission).toMatchObject({status:"active",limits:null});
    expect(detail.responsibility[0]?.plan.publicUpdate).toBe("Comparing notes.");
    expect(detail.attempts[0]?.request.assignment).toBe(text);
    expect(f.cancel).not.toHaveBeenCalled();
    expect(adviseWrapUp).not.toHaveBeenCalled();
    expect(inspectUsage).not.toHaveBeenCalled();
    const state = await f.store.read();
    expect(readAgentState(state)).toEqual(state);
    expect(()=>readAgentState({...state,schemaVersion:6})).toThrow();
    await app.cancel("agent-a", detail.mission!.id);
    await app.refresh("agent-a");
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.cancel.mock.calls[0]![0]).toMatchObject({requestId:detail.attempts[0]!.request.requestId});
    expect((await app.detail("agent-a")).mission?.status).toBe("cancelled");
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.invoke).toHaveBeenCalledOnce();
  });

  test(`${policy}: even a legacy caller's explicit limits stay out of the model and ordinary work`, {timeout:20_000}, async () => {
    const f = await agentApplicationFixture({policy});
    await f.app.send("agent-a",{messageId:"task",text:"Check my notes",intent:"task",limits:agentMissionLimits()});
    await f.app.whenIdle();
    const state = await f.store.read();
    expect(state.missions[0]?.limits).toEqual(agentMissionLimits());
    expect(state.attempts[0]?.request.assignment).toBe("A precise assignment for the existing ordinary runtime.");
    expect(readAgentState({...state,schemaVersion:6})).toEqual(state);
    for (const [call] of f.invoke.mock.calls) {
      const messages = call.messages as ChatMessage[];
      expect(JSON.stringify(messages)).not.toMatch(/agent_work_budget_v1|Owning Agent work allowance|maxModelCalls|workBudget/);
    }
    expect(f.run).toHaveBeenCalledOnce();
  });
}

test("an oversized assignment stops before ordinary execution", {timeout:20_000}, async () => {
  const f = await agentApplicationFixture();
  f.invoke.mockResolvedValueOnce({text:JSON.stringify({decision:{action:"new_session",publicUpdate:"Checking."}}),
    meta:{usage:{inputTokens:6,outputTokens:4,totalTokens:10}}});
  f.invoke.mockResolvedValueOnce({text:"x".repeat(AGENT_WORKSPACE_TEXT_LIMIT+1),meta:{usage:{inputTokens:6,outputTokens:4,totalTokens:10}}});
  await f.app.send("agent-a",{messageId:"request",text:"Check this",intent:"task"});
  await f.app.whenIdle();
  expect((await f.app.detail("agent-a")).mission?.waitingReason).toBe("agents_work_assignment_too_long");
  expect(f.run).not.toHaveBeenCalled();
});

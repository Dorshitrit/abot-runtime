import { afterEach, expect, test } from "vitest";
import { projectOllamaFormat } from "../../model-gateway/structured-output/ollama-format.js";
import { projectOpenAIResponsesFormat } from "../../model-gateway/structured-output/openai-format.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { routeFormat, readRouteChoice } from "../agents/route-decision.js";
import { AGENT_WORK_RESULT_FORMAT } from "../agents/plan-output-contract.js";
import { createAgentApplication } from "../agents/application-service.js";
import { agentApplicationFixture, applicationPlan, returnedWorkDecision, completedAgentWork, disposeAgentApplicationFixtures, trackAgentApplication } from "./support/agents-application-fixture.js";

afterEach(disposeAgentApplicationFixtures, 20_000);

const completed = applicationPlan("complete", { evidenceIds: ["attempt-with-result"], metCriteriaIds: ["request"] });
const blank = {sessions:[], peers:[], canWork:true, canRespond:true, canComplete:false, canClarify:true, direct:true};
test("the route schema is closed on all providers, including the first empty Agent workspace", () => {
  const format = routeFormat(blank);
  const provider = projectOpenAIResponsesFormat(format);
  expect(provider.format).toMatchObject({type:"json_schema",name:"persistent_agent_route_v1"});
  expect(provider.instructions).toEqual([]);
  const ollama = projectOllamaFormat(format);
  const work = {action:"new_session",needsContext:false,publicUpdate:"Checking now."};
  for (const schema of [format.schema,provider.format!.schema as Record<string,unknown>,ollama.format as Record<string,unknown>]) {
    for (const decision of [work,{action:"respond",clarify:false}]) expect(validateJsonSchemaValue(schema,{decision})).toBeUndefined();
    for (const decision of [completed, {...work,sessionId:"mission-id"}, {...work,action:"continue_work_1"},
      {action:"recall_work_1"}, {action:"delegate_peer_1",publicUpdate:"for you"}, {...work,recipientAgentId:"peer"}])
      expect(validateJsonSchemaValue(schema,{decision})).toBeDefined();
  }
  expect(readRouteChoice(JSON.stringify({decision:work}),format)).toEqual(work);
  expect(()=>readRouteChoice(JSON.stringify({decision:work,permission:"full_plus"}),format)).toThrow();
  expect(()=>readRouteChoice(JSON.stringify({decision:{...work,publicUpdate:"x".repeat(361)}}),format)).toThrow();
});

test("only offered targets may be used and completion cannot supply unverified agent-controlled IDs",()=>{
  const format = routeFormat({...blank, sessions:[{key:"work_2",description:"Example"}],
    peers:[{key:"peer_1",description:"Another Agent"}],canRespond:false,canComplete:true,direct:false});
  const checked = (decision:unknown)=>readRouteChoice(JSON.stringify({decision}),format);
  const decision = {action:"complete",reason:"The delegated work is accounted for."};
  expect(checked(decision)).toEqual(decision);
  expect(()=>checked({...decision,reason:"x".repeat(1001)})).toThrow();
  expect(()=>checked({...decision,sessionId:"other"})).toThrow();
  expect(()=>checked({...decision,publicUpdate:"Checking."})).toThrow();
  for (const action of ["continue_work_2","delegate_peer_1"]) expect(checked({action,publicUpdate:"Checking."}).action).toBe(action);
  expect(()=>checked({action:"continue_work_1",publicUpdate:"Checking."})).toThrow();
});

test("returned work has the same two target-free choices in both provider projections", () => {
  const openai = projectOpenAIResponsesFormat(AGENT_WORK_RESULT_FORMAT);
  const ollama = projectOllamaFormat(AGENT_WORK_RESULT_FORMAT);
  expect(openai.instructions).toEqual([]);
  for (const schema of [AGENT_WORK_RESULT_FORMAT.schema, openai.format!.schema as Record<string, unknown>, ollama.format as Record<string, unknown>]) {
    for (const action of ["continue_session", "answer_user"] as const) {
      const decision = returnedWorkDecision(action);
      expect(validateJsonSchemaValue(schema, { decision })).toBeUndefined();
      expect(validateJsonSchemaValue(schema, { decision: { ...decision, sessionId: "foreign-session" } })).toBeDefined();
    }
    expect(validateJsonSchemaValue(schema, { decision: completed })).toBeDefined();
    expect(validateJsonSchemaValue(schema, { decision: { action: "ask_user", reason: "Pause" } })).toBeDefined();
  }
});

for (const policy of ["execution-agent-v1", "supervisor-worker-v1"] as const) {
  test(`${policy} returns the saved worker answer once if the result decision proposes its own target`, { timeout: 20_000 }, async () => {
    const f = await agentApplicationFixture({ policy, choose(state) {
      if (!state.attempts.length) return applicationPlan("start_session");
      return JSON.stringify({ decision: { action: "continue_session", reason: "Try another session.",
        publicUpdate: "I’ll try again.", sessionId: "other-session" } });
    } });
    await f.app.send("agent-a", { messageId: "work", text: "Check the supplied information.", intent: "task" });
    await f.app.whenIdle();
    const detail = await f.app.detail("agent-a");
    expect(detail.mission?.status).not.toBe("awaiting_user_decision");
    expect(detail.messages.at(-1)).toMatchObject({ role: "assistant", text: completedAgentWork.output });
    expect(detail.attempts).toHaveLength(1);
    const before = f.invoke.mock.calls.length;
    await f.app.shutdown(); const restarted = trackAgentApplication(createAgentApplication(f.dependencies));
    await restarted.recover(); await restarted.refresh("agent-a"); await restarted.whenIdle();
    expect(f.invoke).toHaveBeenCalledTimes(before);
    expect((await restarted.detail("agent-a")).messages).toEqual(detail.messages);
    expect(f.run).toHaveBeenCalledOnce();
  });
  test(`${policy} can select answer_user for an automatic greeting without a session`, async () => {
    const f = await agentApplicationFixture({ policy, choose: () => applicationPlan("answer_user") });
    await f.app.send("agent-a", { messageId: "greet", text: "היי", intent: "auto" }); await f.app.whenIdle();
    const result = await f.app.detail("agent-a");
    expect(result.mission?.status).toBe("completed"); expect(result.messages.at(-1)?.role).toBe("assistant");
    expect(result.responsibility).toMatchObject([{ accepted: true, plan: { action: "answer_user", sessionId: null, recipientAgentId: null } }]);
    expect(f.run).not.toHaveBeenCalled();
  });
}

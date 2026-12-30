import { expect, test } from "vitest";
import { createEmptyAgentState, type AgentMission, type AgentState } from "../agents/agent-records.js";
import { projectAgentContext } from "../agents/context-projection.js";
import { receivedDelegationActivity } from "../agents/received-delegations.js";
import { projectAgentDetail } from "../agents/application-view.js";
import { projectRemoteAgentDetail } from "../agents/remote-workspace-view.js";
import type { AgentWorkspaceOperations } from "../agents/workspace-client-contracts.js";
import type { SessionStore } from "../ports.js";
import { applicationPlan } from "./support/agents-application-fixture.js";
import { offerAgentRoute } from "../agents/route-decision.js";
import type { AgentConversationMessage, AgentMailboxRecord } from "../agents/workspace-records.js";
import { agentDefinition } from "./support/agents-foundation-fixture.js";

const start = "2026-11-17T10:00:00.000Z";
const finish = "2026-11-17T10:03:00.000Z";
const turn = "2026-11-17T10:04:00.000Z";
const usage = {attempts:1, modelCalls:2, totalTokens:100, clarificationRounds:0};
const agentId = "recipient";
function mission(id: string, owner: string, status: AgentMission["status"]): AgentMission {
  return {id, agentId:owner, revision:1, status, objective:"Private " + id, successCriteria:[], limits:null,
    waitingReason:null, usage:{...usage, consecutiveNoProgress:0}, createdAt:start, updatedAt:finish};
}
const direct: AgentConversationMessage = {id:"human", agentId, missionId:"chat", createdAt:turn,
  role:"user", purpose:"request", inputIntent:"auto", source:null, text:"What did you receive and report?"};
const chat = {...mission("chat", agentId, "active"), objective:direct.text};
function fixture(count = 1): AgentState {
  const messages: AgentConversationMessage[] = [];
  const mailbox: AgentMailboxRecord[] = [], missions: AgentMission[] = [];
  for (let i = 1; i <= count; i++) {
    const parent = mission("parent" + i, "abot", "completed");
    const child = mission("job" + i, agentId, "completed");
    missions.push(parent,child);
    const id = "exchange" + i, assignment = "Add item " + i, report = "Could not save item " + i;
    const source = {agentId:"abot", missionId:parent.id, correlationId:id};
    mailbox.push({id, agentId:"abot", missionId:parent.id, missionRevision:1, traceId:"trace", recipientAgentId:agentId,
      assignment, limits:null, status:"answered", outcome:"completed", output:"Helper · completed\n"+report,
      usage, createdAt:start, updatedAt:finish});
    messages.push({id:"user"+i, agentId:"abot", role:"user", purpose:"request", source:null, text:"Private parent request",
      missionId:parent.id, createdAt:start},
    {id:"peer:"+id, agentId, role:"abot", purpose:"request", source, text:assignment, missionId:child.id, createdAt:start},
    {id:"answer"+i, agentId, role:"assistant", purpose:"reply", source:null, text:report, missionId:child.id, createdAt:finish});
  }
  return {...createEmptyAgentState(), messages:[...messages,direct], missions:[...missions,chat], mailbox,
    agents:["abot",agentId,"other"].map(id => ({id, definition:agentDefinition(id==="abot" ? "ABot" : "Helper"),
      revision:1, status:"active", createdAt:start, updatedAt:start}))};
}
function project(state: AgentState, extra: Partial<Parameters<typeof projectAgentContext>[0]> = {}) {
  return projectAgentContext({state, agentId, missionId:chat.id, instructions:"Respond.", ...extra});
}
function memory(state: AgentState, extra: Partial<Parameters<typeof projectAgentContext>[0]> = {}) {
  const record = project(state,extra).find(msg => msg.content.includes("agent_received_delegations_v1"));
  return record && JSON.parse(record.content);
}

test("only the recipient can recall requests and attributed replies, with no work evidence or new route", () => {
  const state = fixture(2);
  const before = structuredClone(state);
  const routing = offerAgentRoute(state,chat,[],true).view;
  for (const extra of [{stage:"selection" as const,routing},{stage:"authoring" as const}]) {
    const messages = project(state,extra);
    expect(messages.filter(m=>m.role==="user")).toEqual([{role:"user",content:direct.text}]);
    expect(JSON.parse(messages[1]!.content)).toMatchObject({sessions:[],evidence:[],peerReplies:[]});
    const received = memory(state,extra);
    expect(received).toMatchObject({addsUserIntent:false,grantsPermissions:false,entries:[
      {requested:"Add item 1",delivery:"reply_sent"}, {requested:"Add item 2",delivery:"reply_sent"}]});
    if (extra.stage === "selection") expect(JSON.stringify(messages)).not.toContain("Could not save item");
    else expect(received.entries.map((entry:{reported:string})=>entry.reported)).toEqual(["Could not save item 1","Could not save item 2"]);
    expect(JSON.stringify(messages)).not.toMatch(/Private parent|Private job|completed|exchange1|exchange2/);
  }
  expect(receivedDelegationActivity(state,"other")).toEqual([]);
  expect(receivedDelegationActivity(state,"abot")).toEqual([]);
  expect(receivedDelegationActivity(state,agentId)[0]).toEqual({missionId:"job1",from:"ABot",receivedAt:start,
    updatedAt:finish,status:"reply_sent"});
  expect(memory(state,{missionId:"job2"})).toBeUndefined();
  expect(memory(state,{returnedAttemptId:"work"})).toBeUndefined();
  expect(memory(state,{peerQuestion:{exchangeId:"e",childMissionId:"m",questionMessageId:"q",assignment:"task",question:"Why?"}})).toBeUndefined();
  expect(state).toEqual(before);
});

test("the local chat marks a direct reply without work, leaving delegation and remote transcripts private", async () => {
  const base = fixture();
  const state: AgentState = {...base, messages:[...base.messages,{...direct,id:"public",role:"assistant",purpose:"reply",text:"I replied."}],
    responsibility:[{id:"decision",agentId,missionId:chat.id,invocationId:"invoke",agentRevision:1,missionRevision:1,
      plan:applicationPlan("answer_user"),accepted:true,code:"ok",createdAt:turn}]};
  const workspace = {approvals:{list:async()=>[]}} as unknown as AgentWorkspaceOperations;
  const view = (local:boolean, snapshot = state) => projectRemoteAgentDetail(workspace, {} as SessionStore,
    projectAgentDetail(snapshot,agentId,false), {type:"agents.detail.request",local,allowedModes:["ask"]},snapshot);
  const local = await view(true);
  expect(local.receivedDelegations).toMatchObject([{status:"reply_sent",from:"ABot"}]);
  expect(local.messages).toMatchObject([{id:"human"},{id:"public",noNewCheck:true}]);
  expect(JSON.stringify(local)).not.toMatch(/Could not save item|Add item 1|Private parent/);
  const remote = await view(false);
  expect(remote).not.toHaveProperty("receivedDelegations");
  expect(remote.messages[1]).not.toHaveProperty("noNewCheck");
  const delegated = await view(true,{...state,mailbox:[...state.mailbox,{...state.mailbox[0]!,id:"next",
    agentId,missionId:chat.id,recipientAgentId:"other"}]});
  expect(delegated.messages[1]).not.toHaveProperty("noNewCheck");
});

test("only exact, unique receipts with an existing human origin and the right recipient can be recalled", () => {
  const state = fixture();
  const exchange = state.mailbox[0]!;
  for (const input of [
    {...state, mailbox:[]}, {...state, messages:state.messages.slice(1)},
    {...state, deletingAgentIds:["abot"]}, {...state,deletingAgentIds:[agentId]},
    {...state, messages:[...state.messages,{...state.messages[1]!,id:"duplicate"}]},
    {...state, mailbox:[{...exchange,assignment:"Different content"}]},
    {...state, mailbox:[{...exchange,recipientAgentId:"other"}]},
  ]) {
    expect(memory(input)).toBeUndefined();
    expect(receivedDelegationActivity(input,agentId)).toEqual([]);
  }
});

test("a queued turn cannot see later delivery, a future report, or a side conversation as the answer", () => {
  const state = fixture();
  const earlier = {...direct, createdAt:"2026-11-17T10:01:00.000Z"};
  expect(memory({...state,messages:[earlier,...state.messages.slice(0,-1)]})).toBeUndefined();
  const pending = memory({...state,messages:[...state.messages.slice(0,2),earlier,state.messages[2]!]});
  expect(pending.entries).toEqual([{requested:"Add item 1",delivery:"received",from:"ABot",receivedAt:start}]);
  const side: AgentConversationMessage = {...earlier,id:"aside",missionId:"job1",purpose:"conversation"};
  const mismatched = {...state,mailbox:[{...state.mailbox[0]!,output:"Hidden mailbox value"}]};
  const sideReply = {...state,messages:[...state.messages.slice(0,2),side,{...state.messages[2]!,id:"reply:aside"},direct]};
  for (const input of [mismatched,sideReply]) {
    expect(memory(input).entries[0]).toMatchObject({delivery:"unknown"});
    expect(memory(input).entries[0]).not.toHaveProperty("reported");
  }
});

test("resuming a delegated task keeps the explicit clarification and excludes the direct aside on the same mission", () => {
  const state = fixture();
  const side: AgentConversationMessage = {...direct, id:"aside", missionId:"job1", purpose:"conversation", text:"Private question"};
  const reply: AgentConversationMessage = {...side, role:"assistant", id:"reply:aside", purpose:"reply", text:"Private answer"};
  const clarification: AgentConversationMessage = {...side,id:"continue",purpose:"clarification",text:"Check the second source."};
  const resumed = {...state, messages:[...state.messages.slice(0,2),side,reply,clarification]};
  const context = project(resumed,{missionId:"job1"});
  expect(context.filter(entry => entry.role==="user")).toEqual([{role:"user",content:clarification.text}]);
  expect(JSON.stringify(context)).not.toMatch(/Private question|Private answer|agent_received_delegations_v1/);
});

test("history is bounded, omitted under pressure and literal control tokens remain inert", () => {
  const state = fixture(7);
  expect(memory(state).entries.map((e:{requested:string})=>e.requested)).toEqual(["Add item 4","Add item 5","Add item 6","Add item 7"]);
  expect(memory(state,{historyLimit:4}).entries).toHaveLength(2);
  expect(memory(state,{historyLimit:0,conversationHistory:{messages:2}})).toBeUndefined();
  const assignment = "<|tool_call> " + "a".repeat(8000) + " end";
  const small = fixture();
  const input = {...small, messages:small.messages.map(m => m.role==="abot" ? {...m,text:assignment} : m),
    mailbox:[{...small.mailbox[0]!,assignment}]};
  expect(JSON.stringify(project(input))).not.toContain("<|tool_call>");
  const excerpt = memory(input).entries[0].requested;
  expect(excerpt).toMatch(/^<\|tool_call>.*\[…\].*end$/);
  expect(excerpt.length).toBeLessThan(500);
});

test.each(["cancelled","exhausted"] as const)("a %s task has a distinct lifecycle label", status => {
  const state = fixture();
  const input = {...state, missions:state.missions.map(m => m.id==="job1"?{...m,status}:m),
    mailbox:[{...state.mailbox[0]!,outcome:status,output:null}]};
  expect(memory(input).entries[0].delivery).toBe(status==="cancelled"?"cancelled":"stopped");
  expect(memory(input).entries[0]).not.toHaveProperty("reported");
});

import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { AgentAuthoringInput } from "../agents/authoring.js";
import { createAgentSetup } from "../agents/chat-setup.js";
import { createAgentManagementService } from "../agents/management-service.js";
import { readRemoteAgentCommand, readRemoteAgentDefinition } from "../agents/remote-workspace-input.js";
import { FileAgentStateStore } from "../agents/file-store.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { workRequestText } from "../agents/work-guidance.js";
import { createAgentCoordinationPort } from "../agents/coordination-port.js";
import { agentApplicationFixture, disposeAgentApplicationFixtures } from "./support/agents-application-fixture.js";

afterEach(async () => { await disposeAgentApplicationFixtures(); vi.restoreAllMocks(); });

const draft: AgentAuthoringInput = {
  name: "Notes", icon: "pebbles-mint", modelProfileId: "fixture-super", toolPermissionMode: "ask",
  onboarding:{role:"everyday", custom:"", color:"mint", notes:"", outputs:["plans"],
    style:"balanced", asks:["unclear"], updates:"needed"},
};
const greeting = "What task would you like to add to your list first?";
const modelReply = (text: string) => ({ text, meta: { usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } } });
const guidance = "Use tasks.md for action items. Check the saved file before reporting a change.";

async function fixture(policy: "supervisor-worker-v1"|"execution-agent-v1" = "supervisor-worker-v1") {
  const f = await agentApplicationFixture({policy});
  const {config} = f.dependencies;
  const manager = createAgentManagementService(f.store, config);
  const catalog = await manager.register({authoring:draft},(await f.store.read()).revision);
  const agent = catalog.agents.at(-1)!;
  const setup = createAgentSetup(f.dependencies, manager);
  const command = (op:string, extra:Record<string,unknown>={})=>setup.run(readRemoteAgentCommand({
    type:"agents.setup."+op+".request", targetAgentId:agent.id, expectedAgentRevision:agent.revision, ...extra,
  },true));
  const confirm = (values:Record<string, unknown>={}) => command("finish",{action:"confirm",guidance,projectId:null,...values});
  const reloaded = async () => {
    const store = new FileAgentStateStore(join(config.paths.runtimeDir,"agents","state.json"));
    return (await store.read()).agents.find(item=>item.id===agent.id)!;
  };
  const project = async () => runtimeProjectRepository(config.paths.runtimeDir).create({
    id:"tasks-id",name:"Tasks",directory:await realpath(config.paths.runtimeDir),createdAt:new Date().toISOString(),
  });
  const settled = async () => {
    await vi.waitFor(() => expect(setup.isBusy()).toBe(false));
    return reloaded();
  };
  return {...f, manager, agent, setup, command, confirm, reloaded, project, settled};
}

test.each(["supervisor-worker-v1","execution-agent-v1"] as const)("setup preview for %s cannot start work or change anything until confirmed", async policy=>{
  const f = await fixture(policy);
  const before = await f.store.read();
  const result = await f.command("suggest",{preferences:"Keep my list",draft:"Draft",projectSelected:true});
  expect(result.suggestion).toEqual(expect.any(String));
  expect(f.invoke).toHaveBeenCalledTimes(1);
  const input = f.invoke.mock.calls[0]![0];
  expect(input.modelPreference).toEqual({profileId:"fixture-super",scope:"all"});
  expect(input.messages).toHaveLength(2);
  expect(JSON.stringify(input.messages)).toContain("Keep my list");
  expect(JSON.stringify(input.messages)).not.toContain(f.dependencies.config.paths.runtimeDir);
  expect(await f.store.read()).toEqual(before);
  expect(f.createSession).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  const p = await f.project();
  f.invoke.mockResolvedValueOnce(modelReply(greeting));
  await f.confirm({projectId:p.id});
  const saved = await f.settled();
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const welcome = f.invoke.mock.calls[1]![0];
  expect(welcome.modelPreference).toEqual({ profileId: saved.definition.modelProfileId, scope: "all" });
  expect(welcome.messages).toHaveLength(2);
  expect(JSON.parse((welcome.messages as ChatMessage[])[1]!.content)).toMatchObject({ name: draft.name, guidance });
  expect(JSON.stringify(welcome.messages)).not.toContain(p.directory);
  expect(JSON.stringify(welcome.messages)).not.toContain(result.suggestion);
  expect(f.createSession).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  expect(saved.definition).toMatchObject({projectId:p.id, onboarding:{notes:guidance,workGuidance:true},executionPolicy:policy,toolPermissionMode:"ask"});
  expect(saved.setupGreeting).toEqual({ createdAt: saved.updatedAt, text: greeting });
  expect(saved.definition.basePrompt).toContain(guidance);
  expect(saved.definition.basePrompt).not.toContain(String(result.suggestion));
  expect((await f.store.read()).messages).toEqual([]);
  await expect(f.confirm()).rejects.toThrow("agents_agent_revision_conflict");
  await expect(f.command("suggest",{expectedAgentRevision:saved.revision})).rejects.toThrow("agents_setup_unavailable");
  const peers = await createAgentCoordinationPort({store:f.store,application:()=>f.app}).peers("abot");
  expect(JSON.stringify(peers)).not.toContain(guidance);
  await f.app.send(saved.id,{messageId:"go",text:"Add tea",intent:"auto"});
  await f.app.whenIdle();
  expect(f.run).toHaveBeenCalledOnce();
  const request = f.run.mock.calls[0]![0];
  expect(request).toMatchObject({workGuidance:guidance,projectId:p.id});
  expect(workRequestText(request)).toContain(guidance);
  expect(workRequestText(request)).toContain(request.assignment);
  expect(workRequestText(request)).not.toContain("Your standing focus");
  expect(workRequestText({assignment:"Original"})).toBe("Original");
});

test("confirmation returns before the model, records its actual reply once and survives later profile edits", async () => {
  const f = await fixture();
  let finish!: (result: ReturnType<typeof modelReply>) => void;
  f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await f.confirm({ guidance: "שמור את הרשימה שלי" });
  const agent = await f.reloaded();
  expect(agent.setupGreeting).toBeUndefined();
  expect(f.setup.greetingPending(agent.id, agent.revision)).toBe(true);
  await expect(f.confirm()).rejects.toThrow("agents_agent_revision_conflict");
  const text = "שלום! איזו מטלה תרצה להוסיף לרשימה שלך?";
  finish(modelReply(text));
  const saved = await f.settled();
  expect(saved.revision).toBe(agent.revision);
  expect(saved.setupGreeting).toEqual({ createdAt: saved.updatedAt, text });
  expect(f.setup.greetingPending(agent.id, agent.revision)).toBe(false);
  const state = await f.store.read();
  expect(state.missions).toEqual([]);
  expect(state.messages).toEqual([]);
  expect(state.changes.filter(change => change.kind === "agent_setup_greeted")).toHaveLength(1);
  await f.manager.update(saved.id, { authoring: { ...draft, name: "Renamed",
    onboarding: { ...draft.onboarding, notes: "Update my list" } } }, state.revision);
  expect((await f.reloaded()).setupGreeting).toEqual(saved.setupGreeting);
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.run).not.toHaveBeenCalled();
});

test.each(["provider", "blank", "oversized"])("%s failure leaves instructions saved without a synthetic message", async failure => {
  const f = await fixture();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  if (failure === "provider") f.invoke.mockRejectedValueOnce(new Error("private-provider-detail"));
  else f.invoke.mockResolvedValueOnce(modelReply(failure === "blank" ? "  " : "A".repeat(2001)));
  await f.confirm();
  const saved = await f.settled();
  expect(saved.definition.onboarding?.notes).toBe(guidance);
  expect(saved.setupGreeting).toBeUndefined();
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(JSON.stringify(warning.mock.calls)).not.toContain("private-provider-detail");
  expect(f.run).not.toHaveBeenCalled();
});

test.each(["shutdown", "edit"])("%s discards a late model introduction", async cause => {
  const f = await fixture();
  let finish!: (result: ReturnType<typeof modelReply>) => void;
  f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await f.confirm();
  if (cause === "shutdown") f.setup.close();
  else await f.manager.update(f.agent.id, { authoring: { ...draft, name: "Updated",
    onboarding: { ...draft.onboarding, notes: "Changed guidance" } } }, (await f.store.read()).revision);
  finish(modelReply(greeting));
  expect((await f.settled()).setupGreeting).toBeUndefined();
  expect(f.invoke).toHaveBeenCalledOnce();
});

test("skip is durable UI state and leaves the execution revision, prompt and schedules' binding intact", async()=>{
  const f = await fixture();
  await f.command("finish",{action:"skip"});
  const saved = await f.reloaded();
  expect(saved.setupGreeting).toBeUndefined();
  expect(saved.revision).toBe(f.agent.revision);
  expect(saved.definition.basePrompt).toBe(f.agent.definition.basePrompt);
  expect(saved.definition.onboarding?.setupSkipped).toBe(true);
  await expect(f.confirm()).rejects.toThrow("agents_setup_unavailable");
  expect(f.invoke).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  await f.manager.update(saved.id,{authoring:{...draft,name:"Renamed"}},(await f.store.read()).revision);
  expect((await f.reloaded()).definition.onboarding?.setupSkipped).toBe(true);
});

test("setup rejects stale previews, unknown projects, extra fields and remote or hidden requests", async()=>{
  const f = await fixture();
  await expect(f.confirm({projectId:"not-registered"})).rejects.toThrow("agents_project_unavailable");
  await expect(f.confirm({projectId:"../other"})).rejects.toThrow("agents_input_project");
  await expect(f.confirm({guidance:" "})).rejects.toThrow("agents_input_guidance");
  expect(()=>readRemoteAgentCommand({type:"agents.setup.suggest.request",allowedModes:["ask"]})).toThrow();
  expect(()=>readRemoteAgentCommand({type:"agents.setup.finish.request",toolPermissionMode:"full_plus"},true)).toThrow();
  expect(()=>readRemoteAgentDefinition({type:"agents.create.request",allowedModes:["ask"],authoring:{...draft,projectId:"not-registered"}})).toThrow();
  await expect(f.command("suggest",{targetAgentId:"agent-a"})).rejects.toThrow("agents_setup_unavailable");
  expect(f.invoke).not.toHaveBeenCalled();
  expect((await f.reloaded()).revision).toBe(f.agent.revision);
  f.invoke.mockImplementationOnce(async()=>{
    await f.manager.update(f.agent.id,{authoring:{...draft,name:"Other"}},(await f.store.read()).revision);
    return {text:"Old draft",meta:{usage:{inputTokens:1,outputTokens:1,totalTokens:2}}};
  });
  await expect(f.command("suggest")).rejects.toThrow("agents_agent_revision_conflict");
  expect(f.setup.isBusy()).toBe(false);
  expect((await f.reloaded()).definition.onboarding?.notes).toBe("");
});

test("omitting the binding keeps it across legacy edits, null clears it and manual notes stay private to management", async()=>{
  const f=await fixture();
  const p=await f.project();
  const authoring={...draft, onboarding:{...draft.onboarding, notes:"Already set"}};
  let c=await f.manager.update(f.agent.id,{authoring:{...authoring,projectId:p.id}},(await f.store.read()).revision);
  c=await f.manager.update(f.agent.id,{authoring},c.revision);
  const saved=await f.reloaded();
  expect(saved.definition.projectId).toBe(p.id);
  expect(saved.definition.onboarding?.workGuidance).toBeUndefined();
  await expect(f.command("suggest",{expectedAgentRevision:saved.revision})).rejects.toThrow("agents_setup_unavailable");
  await f.manager.update(f.agent.id,{authoring:{...authoring,projectId:null}},c.revision);
  expect((await f.reloaded()).definition.projectId).toBeUndefined();
});

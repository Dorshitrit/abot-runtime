import { afterEach, expect, test } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SessionRecord } from "../../sessions/types.js";
import { saveConversationFiles } from "../../runtime/command-sandbox/review/conversation-files.js";
import { conversationSandboxReceipts } from "./conversation-sandbox-receipts.js";

const id = "a".repeat(64), temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, {recursive:true, force:true}))); });
const observation = {kind: "runtime_execution_tool_observation_v1", requestId: "request", results: [{executionId: "execution",
  adapterResult: {kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: {tool: "exec", data: {sandboxed: true, workspace: {temporary: true}, changeSetId: id}}}}]};
function session(meta: Record<string, unknown>, observed = observation): SessionRecord {
  const createdAt = "2026-11-27T12:00:00Z";
  return {id: "session", title: "Sandbox", createdAt, updatedAt: createdAt, lastAgentMode: "reasoning", messageCount: 1,
    messages: [{id: "message", createdAt, source: "request", kind: "terminal", role: "assistant", requestId: "request",
      observationContent: JSON.stringify(observed), content: id}],
    requests: [{sessionId: "session", requestId: "request", status: "completed", createdAt, updatedAt: createdAt, lastSeqNo: 1,
      generation: "generation", events: [{type: "event", requestId: "request", seqNo: 1, timestamp: createdAt, payload: {
        name: "tool.completed", sessionId: "session", requestId: "request", generation: "generation", executionId: "execution", tool: "exec", meta,
      }}]}]};
}
test("legacy exports use the structured result from the same completed execution", async () => {
  const source = session({commandSandbox:true});
  expect(await conversationSandboxReceipts(source,"request","unused")).toEqual([{executionId:"execution",source:"local",changeSetId:id,temporary:true}]);
  source.requests![0].events[0].payload.generation = "old";
  expect(await conversationSandboxReceipts(source,"request","unused")).toEqual([]);
  const untrusted = session({commandSandbox:true}, {...observation, requestId:"other"});
  expect(await conversationSandboxReceipts(untrusted,"request","unused")).toEqual([]);
  const duplicated = session({commandSandbox:true});
  duplicated.requests![0].events.push(duplicated.requests![0].events[0]);
  expect(await conversationSandboxReceipts(duplicated,"request","unused")).toEqual([]);
});
test("a new manifest binds precisely the changed files to this session and request", async () => {
  const base=await realpath(await mkdtemp(join(tmpdir(),"abot-conversation-files-"))); temporary.push(base);
  const state=join(base,"command-sandbox"), change={path:"result.txt",after:"result",executable:false};
  const fileReceiptId=await saveConversationFiles(state,"session","request",[change], new Map(),true,undefined,id,undefined,new Map([[change.path,"version"]]));
  const event={source:"local",temporary:true,changeSetId:id,fileReceiptId};
  expect((await conversationSandboxReceipts(session({sandboxFiles:event}),"request",state))[0].files).toMatchObject([{path:"result.txt",state:"temporary",operation:"created",fileVersion:"version"}]);
  const forged = {...event,changeSetId:"b".repeat(64)};
  expect(await conversationSandboxReceipts(session({sandboxFiles:forged}),"request",state)).toEqual([]);
  const swapped=await saveConversationFiles(state,"other","request",[change],new Map(),true,undefined,id);
  expect(await conversationSandboxReceipts(session({sandboxFiles:{...event,fileReceiptId:swapped}}),"request",state)).toEqual([]);
});
test("a projectless session lists files saved into its configured agent work folder", async () => {
  const base=await realpath(await mkdtemp(join(tmpdir(),"abot-conversation-files-"))); temporary.push(base);
  const state=join(base,"command-sandbox"), agentWork=join(base,"agent-work"), change={path:"result.txt",after:"result",executable:false};
  // A directory that cannot be captured as an output root keeps the source identity in the manifest.
  const source=(directory:string)=>({id:"agent-work",directory,device:"1",inode:"2",birthtimeNs:"3",source:"agent_work" as const});
  const save=(directory:string)=>saveConversationFiles(state,"session","request",[change],new Map(),false,source(directory),undefined,new Set([change.path]));
  const event=async(directory:string)=>session({sandboxFiles:{source:"local",temporary:false,fileReceiptId:await save(directory)}});
  const saved=await event(agentWork);
  expect(await conversationSandboxReceipts(saved,"request",state,agentWork)).toMatchObject([{temporary:false,files:[{path:"result.txt",state:"applied"}]}]);
  expect(await conversationSandboxReceipts(saved,"request",state)).toEqual([]);
  expect(await conversationSandboxReceipts(await event(join(base,"elsewhere")),"request",state,agentWork)).toEqual([]);
  const selected={...saved,project:{id:"project",name:"Project",directory:agentWork}} as SessionRecord;
  expect(await conversationSandboxReceipts(selected,"request",state,agentWork)).toHaveLength(1);
  const temporaryInProject=session({sandboxFiles:{source:"local",temporary:true,changeSetId:id}});
  expect(await conversationSandboxReceipts({...temporaryInProject,project:selected.project},"request",state,agentWork)).toEqual([]);
});

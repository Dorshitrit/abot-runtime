import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import { projectSandboxWriteReceipt } from "../../plugin-sdk/sandbox-write-receipt.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { saveConversationFiles } from "../command-sandbox/review/conversation-files.js";
import { createSandboxFileWriteReader } from "../command-sandbox/review/file-writes.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import type { ModelGatewayClient } from "../ports.js";
import { createRequestExecutionScope, type RequestExecutionScope } from "../request/execution-scope.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import {
  projectSupervisorCallIdentity, projectSupervisorResumeContext, runSupervisorDecision,
} from "../steps/supervisor-decision/index.js";
import { commitSkillFixture, CORE_SKILL_DOCUMENT } from "./support/core-skill-read-context-fixture.js";
import {
  createSupervisorMemoryFusionFixture, memoryFusionCapsules, memoryFusionFormat, type MemoryFusionInput,
} from "./support/supervisor-memory-fusion-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const path = "exports/partial.txt";
const memoryFormat = "supervisor_decision_with_memory_candidates";
const selectionFormat = "supervisor_skill_selection";
const authorFormat = "supervisor_skill_authoring";
const offersSkills = (input: MemoryFusionInput) => JSON.stringify(input.format).includes('"read_skills"');

async function returnedWorker(request: RequestExecutionScope, data: unknown) {
  const ledger = createRoleCallLedger({
    requestId: request.requestId, policy: createRequestRoleCallPolicy(request.executionPolicy),
  });
  const root = await commitSkillFixture(ledger, { authority: "runtime", type: "create_root" });
  const callerCallId = projectSupervisorCallIdentity(root.head).callId;
  const opened = await commitSkillFixture(ledger, {
    authority: "active_role", type: "open_child", callerCallId, roleId: "worker", objective: "Export the records.",
  });
  const { callId, activationCount } = opened.head.state.calls.at(-1)!;
  const begun = await commitSkillFixture(ledger, {
    authority: "active_role", type: "begin_capability_execution", callId, invocationAttempt: activationCount,
    capabilityId: "execute_command", declaredEffect: "mixed", intent: "Export records.", controlsJson: "{}",
  });
  await commitSkillFixture(ledger, {
    authority: "runtime", type: "settle_capability_execution", callId,
    executionId: begun.head.state.capabilityExecutions.at(-1)!.executionId,
    outcome: "succeeded", summary: "Exported one file.",
    exactResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "exec", ok: true, producedNewInformation: true, content: "Exported one file.", data },
    },
  });
  const returned = await commitSkillFixture(ledger, {
    authority: "runtime", type: "return_child", callerCallId, childCallId: callId,
    outcome: "completed", summary: "Export finished.",
  });
  const head = returned.head;
  return {
    call: projectSupervisorCallIdentity(head), skillReadHead: head, resume: projectSupervisorResumeContext(ledger, returned),
    toolResults: projectRequestToolResults({ ledger, head, callId: callerCallId, modelStep: "supervisor.decision" }),
  };
}

test.each([
  { route: "standalone", formats: ["supervisor_decision"] },
  { route: "fused", formats: [memoryFormat] },
  { route: "tight budget", formats: [memoryFormat] },
  { route: "optional count failure", formats: [memoryFormat] },
  { route: "defer memory", formats: ["supervisor_resume_skill_routing"] },
  { route: "defer Skills", formats: [selectionFormat, memoryFormat] },
  { route: "author Skill", formats: ["supervisor_resume_skill_routing", authorFormat] },
])("Supervisor admits host-confirmed paths only on the routing wire ($route)", async ({ route, formats }) => {
  const f = createSupervisorMemoryFusionFixture();
  const author = route === "author Skill";
  const { sessionId, requestId } = f.request;
  const runtimeDir = await realpath(await mkdtemp(join(tmpdir(), "abot-routing-write-")));
  onTestFinished(() => rm(runtimeDir, { recursive: true, force: true }));
  const fileReceiptId = await saveConversationFiles(
    join(runtimeDir, "command-sandbox"), sessionId, requestId,
    [{ path, after: "private file contents", executable: false }], new Map(), false, undefined, undefined, new Set([path]),
  );
  const { data } = projectSandboxWriteReceipt({
    workspace: { includedFiles: 1, excludedInputs: 0, excludedOutputs: 0, fileReceiptId }, appliedFiles: 1,
  });
  const toolResources = new RequestToolResources();
  onTestFinished(() => toolResources.dispose());
  toolResources.readFileWrites = createSandboxFileWriteReader(runtimeDir, sessionId, requestId);
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const { profile, model } = resolveModelInvocation(input);
    const withPath = JSON.stringify(input.messages).includes(path);
    if (withPath && route === "optional count failure") throw new Error("optional count unavailable");
    const tooLarge = (route === "tight budget" && withPath) ||
      (route === "defer memory" && memoryFusionFormat(input) === memoryFormat) ||
      (route === "defer Skills" && memoryFusionFormat(input) !== selectionFormat && offersSkills(input));
    return {
      inputTokens: tooLarge ? 33_000 : 1_000, source: "provider_input_token_count", profileId: profile.id,
      provider: profile.provider, model, contextWindowTokens: profile.contextWindowTokens,
    };
  });
  const original = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async input => {
    const format = memoryFusionFormat(input);
    if (format === selectionFormat) return { text: JSON.stringify({ decision: { action: "continue" } }), meta: {} };
    if (!author) return original(input);
    const decision = format === authorFormat ? { action: "no_save", reason: "No new procedure." } : { action: "author_skill" };
    return { text: JSON.stringify({ decision }), meta: {} };
  });
  const skills = {
    list: () => [CORE_SKILL_DOCUMENT], read: () => CORE_SKILL_DOCUMENT,
    create: vi.fn(), update: vi.fn(),
  };
  const request = createRequestExecutionScope({
    seed: {
      ...f.request, toolResources, longTermMemory: route === "standalone" || author ? undefined : f.memory,
      modelGatewayClient: { ...f.request.modelGatewayClient, countInputTokens },
    },
    executionPolicy: f.request.executionPolicy,
    knowledgeSkillStore: route === "standalone" ? undefined : skills,
    createWorkerCapabilities: () => f.request.workerCapabilities.provider,
  });
  const options = await returnedWorker(request, data);
  await runSupervisorDecision(request, { ...options, availableSkillWriteOperationIds: author ? ["create_skill"] : [] });
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(memoryFusionFormat)).toEqual(formats);
  const routing = calls[formats[0] === selectionFormat ? 1 : 0]!;
  expect(routing.modelStep).toBe("supervisor.decision");
  expect(offersSkills(routing)).toBe(route !== "standalone" && route !== "defer Skills");
  expect(countInputTokens.mock.calls.some(([input]) => JSON.stringify(input.messages).includes(path))).toBe(true);
  const receipt = options.toolResults.results[0]!;
  const admitted = route !== "tight budget" && route !== "optional count failure";
  const visible = admitted ? { ...receipt, appliedFileWrites: { paths: [path], omitted: 0 } } : receipt;
  expect(memoryFusionCapsules(routing, "runtime_request_tool_results_v1").map(packet => packet.results)).toEqual([[visible]]);
  expect(JSON.stringify(routing.messages).includes(path)).toBe(admitted);
  expect(JSON.stringify(calls.filter(input => input !== routing))).not.toContain(path);
  expect(JSON.stringify(calls)).not.toContain("private file contents");
  expect(JSON.stringify(calls)).not.toContain("fileReceiptId");
  expect(JSON.stringify(options)).not.toContain(path);
});

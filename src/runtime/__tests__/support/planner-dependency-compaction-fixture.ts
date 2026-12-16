import { vi } from "vitest";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ModelGatewayClient } from "../../ports.js";
import { projectRequestToolResults } from "../../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../../context/semantic-compaction/index.js";
import { projectSuperCompactionConfiguration } from "../../context/super-compaction/configuration.js";
import { createRoleCallLedger, requireRoleCallChildReturnCommit, type RoleCallLedger } from "../../orchestration/role-calls/index.js";
import { createRequestRoleCallPolicy } from "../../request/role-call-policy.js";
import { runWorkerDecision } from "../../steps/worker-decision/run.js";
import { CORE_SKILL_DOCUMENT } from "./core-skill-read-context-fixture.js";
import { createInvalidOutputRequest } from "./invalid-output-request.js";
import { deriveTestRequestExecutionScope } from "./request-execution-scope.js";
import { commitDependencyCommand } from "./super-dependency-observation-fixture.js";
import { workerFusedReply } from "./worker-evidence-script.js";

export const SOURCE_BODY = "ORIGINAL_SIBLING_OBSERVATION";
export const EXCLUDED = "Unselected sibling evidence";
export const compactFact = (sourceRef: string) => `Verified observations for ${sourceRef}.`;

export function countEnvelope(messages: unknown, format?: unknown) {
  return Math.ceil((Buffer.byteLength(JSON.stringify(messages)) + Buffer.byteLength(JSON.stringify(format ?? {}))) / 3);
}

export async function plannerDependencyFixture(settings: { sharedInherited?: boolean } = {}) {
  const counts: { step?: string; tokens: number; messages: readonly ChatMessage[] }[] = [];
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const inputTokens = countEnvelope(input.messages, input.format);
    counts.push({ step: input.modelStep, tokens: inputTokens, messages: input.messages as readonly ChatMessage[] });
    return { inputTokens, profileId: "test", provider: "ollama", model: "test", contextWindowTokens: 32_000, source: "provider_input_token_count" };
  });
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    if (input.modelStep === "worker.decision") return workerFusedReply(input, { action: "return_result" }, "Observed the assigned documents.");
    if (input.modelStep === "planner.decision")
      return { text: JSON.stringify({ decision: { action: "return_result", result: "Checked the selected sibling results." } }), meta: {} };
    if (input.modelStep === "super.compact.whole_source") {
      const capsule = JSON.parse((input.messages as readonly ChatMessage[]).at(-1)!.content);
      return { text: JSON.stringify({ digest: compactFact(capsule.sourceSlice.sourceRef), continuation: "Ready to assess the assigned reports." }), meta: {} };
    }
    if (input.modelStep === "super.compact.continuation") return { text: "The previous observation is recorded.", meta: {} };
    throw new Error(`unexpected planner fixture model step: ${input.modelStep}`);
  });
  const base = createInvalidOutputRequest(invoke);
  const reportRequest = deriveTestRequestExecutionScope(base, {
    modelPolicy: { ...base.modelPolicy!, profiles: {
      test: { provider: "local", model: "test", contextWindowTokens: 256_000 },
    } },
  });
  const seeded = deriveTestRequestExecutionScope(base, {
    runnerConfig: { ...base.runnerConfig, context: { ...base.runnerConfig.context,
      outputReserveTokens: 4096, safetyReserveTokens: 1200, attachmentReserveTokens: 0 },
      steps: { ...base.runnerConfig.steps, "context.compact": { timeoutMs: 20_000 } } },
    modelPolicy: { ...base.modelPolicy!, profiles: { test: { provider: "local", model: "test", contextWindowTokens: 32_000 } } },
    modelGatewayClient: { ...base.modelGatewayClient, countInputTokens },
  });
  const request = deriveTestRequestExecutionScope(seeded, projectSuperCompactionConfiguration(seeded, seeded.executionPolicy.authority));
  const ledger = createRoleCallLedger({ requestId: request.requestId, policy: createRequestRoleCallPolicy(request.executionPolicy) });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  await commit({ authority: "runtime", type: "create_root" });
  await commit({ authority: "runtime", type: "record_skill_read", callId: "call-1", invocationAttempt: 1, steeringVersion: 0,
    operation: "read_skills", selectors: [CORE_SKILL_DOCUMENT.skillId], result: { outcome: "completed", skills: [CORE_SKILL_DOCUMENT] } });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", objective: "Observe another document." });
  await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: ledger.current().state.activeCallId, outcome: "completed", summary: EXCLUDED });
  const excluded = ledger.current().state.results.at(-1)!;
  if (settings.sharedInherited) {
    await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", objective: "Establish shared document history." });
    await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: ledger.current().state.activeCallId,
      outcome: "completed", summary: "Shared document history. " + "An earlier read observed this condition. ".repeat(140) });
  }
  const inherited = settings.sharedInherited ? ledger.current().state.results.at(-1)! : undefined;
  const firstSelected = ledger.current().state.results.length;
  // The first sibling Planner selects the excluded report. It is valid in that scope only.
  const receiptCounts = [0, 5, 0, 6, 6, 0];
  for (const [index, receiptCount] of receiptCounts.entries()) {
    const previousRefs = ledger.current().state.results.slice(firstSelected).map(result => result.resultRef);
    if (index === 0) previousRefs.push(excluded.resultRef);
    if (inherited && (index === 1 || index === 4)) previousRefs.push(inherited.resultRef);
    await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1",
      roleId: index === 0 ? "planner" : "worker", objective: `Assess assigned batch ${index}.`, dependencyResultRefs: previousRefs });
    const childId = ledger.current().state.activeCallId!;
    for (let i = 0; i < receiptCount; i++) {
      const child = ledger.current().state.calls.find(call => call.callId === childId)!;
      const label = `document-${index}-${i}`;
      await commit({ authority: "active_role", type: "begin_capability_execution", callId: childId,
        invocationAttempt: child.activationCount, capabilityId: "read_document", declaredEffect: "observation",
        controlsJson: "{}", intent: label, actionFingerprint: hash(label) });
      await commit({ authority: "runtime", type: "settle_capability_execution", callId: childId,
        executionId: ledger.current().state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded", observedEffect: "observation",
        summary: `Read ${label}. ${"Receipt detail. ".repeat(60)}`,
        exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
          result: { ok: true, tool: "read_document", content: `${SOURCE_BODY} ${label}. ${"Observation. ".repeat(510 + index * 15)}`, producedNewInformation: true } } });
    }
    if (receiptCount === 0) {
      await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: childId,
        outcome: "failed", summary: `Observation batch ${index} stopped. ` + "The available evidence did not establish completion. ".repeat(4) });
      continue;
    }
    const head = ledger.current();
    const child = head.state.calls.find(call => call.callId === childId)!;
    const report = await runWorkerDecision(reportRequest, {
      call: child, requestToolResults: projectRequestToolResults({ ledger, head, callId: childId, modelStep: "worker.decision" }),
      capabilitySource: { ledger, head, binding: Object.freeze({ requestId: request.requestId, ledger,
        callId: childId, invocationAttempt: child.activationCount, capabilities: Object.freeze([]) }) },
    });
    if (report.action !== "return_result" || !report.workerReportBinding) throw new Error("test_worker_report_binding_missing");
    await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: childId,
      outcome: "completed", summary: report.result, workerReportBinding: report.workerReportBinding });
  }
  const selected = ledger.current().state.results.slice(firstSelected);
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "planner",
    objective: "Assess the selected sibling reports.", dependencyResultRefs: selected.map(result => result.resultRef) });
  const head = ledger.current();
  const call = head.state.calls.find(frame => frame.callId === head.state.activeCallId)!;
  const options = { call, dependencyHead: head, availableChildRoleIds: ["worker"] as const,
    toolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "planner.decision" }) };
  return { request, ledger, head, call, selected, excluded, inherited, options, counts, invoke, scopeId: `role:planner:${call.callId}:continuation` };
}

/** An approval snapshot is admissible only while a delegated capability is parked. */
export async function parkPlannerChild(ledger: RoleCallLedger, plannerCallId: string) {
  const objective = "Check the compacted assessment.";
  await commitDependencyCommand(ledger, { authority: "active_role", type: "open_child", callerCallId: plannerCallId,
    roleId: "worker", objective, plannerPlan: { mode: "declare", plan: { summary: objective, items: [{ title: "Verify", objective }] },
      selectedItemIndexes: [0] } });
  const childCallId = ledger.current().state.activeCallId!;
  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution", callId: childCallId,
    invocationAttempt: 1, capabilityId: "read_document", declaredEffect: "observation", intent: objective, controlsJson: "{}" });
}

export async function returnParkedPlannerChild(ledger: RoleCallLedger, plannerCallId: string) {
  const childCallId = ledger.current().state.activeCallId!;
  const executionId = ledger.current().state.capabilityExecutions.at(-1)!.executionId;
  await commitDependencyCommand(ledger, { authority: "runtime", type: "settle_capability_execution", callId: childCallId,
    executionId, outcome: "succeeded", observedEffect: "observation", summary: "Checked the assessment.",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "read_document", content: "Checked the assessment.", producedNewInformation: true } } });
  const returned = await ledger.apply({ expectedHead: ledger.current(), command: { authority: "runtime", type: "return_child",
    callerCallId: plannerCallId, childCallId, outcome: "completed", summary: "Checked the assessment." } });
  if (!returned.ok) throw new Error(returned.code);
  return requireRoleCallChildReturnCommit(returned);
}

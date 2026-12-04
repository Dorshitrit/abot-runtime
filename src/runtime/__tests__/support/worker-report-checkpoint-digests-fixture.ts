import { expect, vi } from "vitest";
import { projectCanonicalCapabilityResultCompactionSources } from "../../context/capability-result-compaction-source.js";
import { projectRequestToolResults } from "../../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../../context/semantic-compaction/index.js";
import { composeRoleCallPlanChildObjective, createRoleCallLedger, projectRoleChildReturnContext } from "../../orchestration/role-calls/index.js";
import { requireRoleCallChildReturnCommit } from "../../orchestration/role-calls/child-return.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../../orchestration/worker-capabilities/index.js";
import type { ModelGatewayClient } from "../../ports.js";
import { createRequestRoleCallPolicy } from "../../request/role-call-policy.js";
import { projectPlannerDecisionPlanContext } from "../../steps/planner-decision/plan.js";
import { runPlannerDecision } from "../../steps/planner-decision/run.js";
import { runWorkerDecision } from "../../steps/worker-decision/run.js";
import { createInvalidOutputRequest } from "./invalid-output-request.js";
import { deriveTestRequestExecutionScope } from "./request-execution-scope.js";
import { compactContinuation } from "./semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./super-dependency-observation-fixture.js";
import { workerFusedReply } from "./worker-evidence-script.js";

import { buildPlannerChildContinuationMessages } from "../../steps/planner-decision/resume.js";

export async function workerReportCheckpointDigestFixture(replacementDigest?: string) {
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => ({
    inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(input.messages), "utf8") / 4),
    profileId: "test", model: "test", provider: "ollama", contextWindowTokens: 64_000, source: "provider_input_token_count",
  }));
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    const lastMeasurement = countInputTokens.mock.calls.filter(([candidate]) => candidate.modelStep === input.modelStep).at(-1);
    expect(lastMeasurement?.[0].messages, `Measured input for ${input.modelStep}`).toEqual(input.messages);
    if (input.modelStep === "worker.decision") return workerFusedReply(input, { action: "return_result" }, "Inspection assessed.");
    if (input.modelStep === "planner.decision") return { text: JSON.stringify({ decision: { action: "return_result", result: "Inspection complete." } }), meta: {} };
    throw new Error(`Unexpected model step: ${input.modelStep}`);
  });
  const base = createInvalidOutputRequest(invoke);
  const request = deriveTestRequestExecutionScope(base, { modelGatewayClient: { ...base.modelGatewayClient, countInputTokens } });
  const ledger = createRoleCallLedger({ requestId: request.requestId, policy: createRequestRoleCallPolicy(request.executionPolicy) });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  const items = [
    { title: "Inspect", objective: "Inspect the four supplied documents." },
    { title: "Compare", objective: "Compare the previously inspected documents." },
  ];
  await commit({ authority: "runtime", type: "create_root" });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "planner", objective: request.prompt });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-2", roleId: "worker",
    objective: composeRoleCallPlanChildObjective([items[0]!], 8192),
    plannerPlan: { mode: "declare", plan: { summary: "Inspect and compare the documents.", items }, selectedItemIndexes: [0] } });
  const first = ledger.current().state.calls.at(-1)!;
  for (const index of [1, 2, 3, 4]) {
    await commit({ authority: "active_role", type: "begin_capability_execution", callId: first.callId,
      invocationAttempt: ledger.current().state.calls.at(-1)!.activationCount, capabilityId: "read_source", declaredEffect: "observation",
      intent: "Inspect the source.", controlsJson: JSON.stringify({ source: index }), actionFingerprint: hash(`read ${index}`) });
    await commit({ authority: "runtime", type: "settle_capability_execution", callId: first.callId,
      executionId: ledger.current().state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded", observedEffect: "observation",
      summary: `Inspected source ${index}.`, exactResult: { kind: "generic_capability_result_v1", authority: "capability_adapter",
        status: "executed", ok: true, payload: { content: `OMITTED_SOURCE_PAYLOAD_${index}` } } });
  }
  const head = ledger.current();
  const sources = projectCanonicalCapabilityResultCompactionSources({ head, callId: first.callId });
  expect(sources).toHaveLength(4);
  const digests = sources.map(({ sourceRef, sourceFingerprint }) => ({
    sourceRef, sourceFingerprint, digest: `Preserved findings for [${sourceRef}].`,
  }));
  const store = request.contextCompactionStore!;
  store.registerSources(sources);
  store.commit({
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId, currentRequestFingerprint: hash(request.prompt),
    scopeId: `worker:${first.callId}:request-tool-results`, roleId: "worker", callId: first.callId,
    objectiveFingerprint: hash(first.objective!), sourceRevision: head.revision, contextLane: "role_continuation",
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS, sourceDigests: digests,
    continuation: compactContinuation({ currentState: "Four document inspections have settled." }),
  });

  async function returnWorker() {
    const head = ledger.current();
    const call = head.state.calls.find(candidate => candidate.callId === head.state.activeCallId)!;
    const decision = await runWorkerDecision(request, {
      call, requestToolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" }),
      capabilitySource: { ledger, head, binding: Object.freeze({ requestId: request.requestId, ledger, callId: call.callId,
        invocationAttempt: call.activationCount, capabilities: Object.freeze([]) }) },
    });
    if (decision.action !== "return_result") throw new Error("Expected a Worker handoff.");
    const returned = await ledger.apply({ expectedHead: ledger.current(), command: { authority: "runtime", type: "return_child",
      callerCallId: call.parentCallId!, childCallId: call.callId, outcome: "completed", summary: decision.result,
      ...(decision.workerReportBinding ? { workerReportBinding: decision.workerReportBinding } : {}) } });
    if (!returned.ok) throw new Error(returned.code);
    return requireRoleCallChildReturnCommit(returned);
  }
  await returnWorker();
  const firstResult = ledger.current().state.results.at(-1)!;
  const saved = JSON.parse(firstResult.summary);
  expect(saved.evidence.requestToolResults.semanticCheckpoint.coveredSources).toEqual(digests);
  const originalCheckpoint = store.get(`worker:${first.callId}:request-tool-results`)!;
  if (replacementDigest !== undefined) {
    const sourceDigests = digests.map((digest, index) => index === 0 ? { ...digest, digest: replacementDigest } : digest);
    store.commit({ ...originalCheckpoint, sourceDigests });
  }
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-2", roleId: "worker",
    objective: composeRoleCallPlanChildObjective([items[1]!], 8192), dependencyResultRefs: [firstResult.resultRef],
    plannerPlan: { mode: "select", itemIds: ["plan-call-2-item-2"] } });
  const returned = await returnWorker();
  const planner = returned.head.state.calls.find(call => call.callId === "call-2")!;
  await runPlannerDecision(request, {
    call: planner, availableChildRoleIds: ["worker"], dependencyHead: returned.head,
    toolResults: projectRequestToolResults({ ledger, head: returned.head, callId: planner.callId, modelStep: "planner.decision" }),
    planContext: projectPlannerDecisionPlanContext({ ledger, call: planner }),
    progress: { kind: "role_child", ledger, commit: returned },
  });
  expect(invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(["worker.decision", "worker.decision", "planner.decision"]);
  const resume = projectRoleChildReturnContext(ledger, returned);
  const originalChildren = buildPlannerChildContinuationMessages({
    resume, currentCallId: planner.callId, currentInvocationAttempt: planner.activationCount,
    planContext: projectPlannerDecisionPlanContext({ ledger, call: planner }),
  });
  const [firstInput, secondInput, plannerInput] = invoke.mock.calls.map(([input]) => input);
  return { request, ledger, head: returned.head, planner, firstResult, secondResult: returned.head.state.results.at(-1)!,
    digests, originalChildren, firstInput: firstInput!, secondInput: secondInput!, plannerInput: plannerInput! };
}

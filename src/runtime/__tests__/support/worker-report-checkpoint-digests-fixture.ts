import { expect, vi } from "vitest";
import type { CanonicalToolExecutionResult } from "../../orchestration/capability-adapters/result.js";
import { projectCanonicalCapabilityResultCompactionSources } from "../../context/capability-result-compaction-source.js";
import { createDependencyResultSource } from "../../context/semantic-compaction/super-dependency-result-source.js";
import { projectRequestToolResults } from "../../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../../context/semantic-compaction/index.js";
import { composeRoleCallPlanChildObjective, createRoleCallLedger } from "../../orchestration/role-calls/index.js";
import { requireRoleCallChildReturnCommit } from "../../orchestration/role-calls/child-return.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../../orchestration/worker-capabilities/index.js";
import type { ModelGatewayClient } from "../../ports.js";
import { createRequestRoleCallPolicy } from "../../request/role-call-policy.js";
import {
  projectSupervisorCallIdentity, projectSupervisorResumeContext, runSupervisorDecision,
} from "../../steps/supervisor-decision/index.js";
import { buildSupervisorContinuationPart } from "../../steps/supervisor-decision/resume.js";
import { runWorkerDecision } from "../../steps/worker-decision/run.js";
import { createInvalidOutputRequest } from "./invalid-output-request.js";
import { deriveTestRequestExecutionScope } from "./request-execution-scope.js";
import { compactContinuation } from "./semantic-compaction-contract-fixture.js";
import { commitDependencyCommand, settleFixtureExecution } from "./super-dependency-observation-fixture.js";
import { workerFusedReply } from "./worker-evidence-script.js";

export async function workerReportCheckpointDigestFixture(
  replacementDigest?: string, checkpointSources: "own" | "single" | "inherited" = "own", shortDigest = false,
  followUp?: "full" | "compacted" | "relay",
  processResult?: CanonicalToolExecutionResult,
) {
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => ({
    inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(input.messages), "utf8") / 4),
    profileId: "test", model: "test", provider: "ollama", contextWindowTokens: 64_000, source: "provider_input_token_count",
  }));
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
    const lastMeasurement = countInputTokens.mock.calls.filter(([candidate]) => candidate.modelStep === input.modelStep).at(-1);
    expect(lastMeasurement?.[0].messages, `Measured input for ${input.modelStep}`).toEqual(input.messages);
    if (input.modelStep === "worker.decision") return workerFusedReply(input, { action: "return_result" }, "Inspection assessed.");
    if (input.modelStep === "supervisor.decision") return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
    throw new Error(`Unexpected model step: ${input.modelStep}`);
  });
  const base = createInvalidOutputRequest(invoke);
  const request = deriveTestRequestExecutionScope(base, { modelGatewayClient: { ...base.modelGatewayClient, countInputTokens } });
  const ledger = createRoleCallLedger({ requestId: request.requestId, policy: createRequestRoleCallPolicy(request.executionPolicy) });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  const single = checkpointSources === "single";
  const items = [
    { title: "Inspect", objective: single ? "Inspect the supplied document." : "Inspect the four supplied documents." },
    { title: "Compare", objective: "Compare the previously inspected documents." },
  ];
  if (checkpointSources === "inherited") items.unshift({ title: "Collect", objective: "Collect the source material." });
  const compareIndex = items.length - 1;
  if (followUp) items.push({ title: "Check", objective: "Check the comparison against the inspection." });
  await commit({ authority: "runtime", type: "create_root" });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", workerSteeringVersion: 0,
    objective: composeRoleCallPlanChildObjective([items[0]!], 8192),
    plannerPlan: { mode: "declare", plan: { summary: "Inspect and compare the documents.",
      items: items.map(item => ({ ...item, workerCapabilityScope: null })) }, selectedItemIndexes: [0] } });
  const inspector = ledger.current().state.calls.at(-1)!;
  for (const index of single ? [1] : [1, 2, 3, 4]) {
    await commit({ authority: "active_role", type: "begin_capability_execution", callId: inspector.callId,
      invocationAttempt: ledger.current().state.calls.at(-1)!.activationCount, capabilityId: "read_source", declaredEffect: "observation",
      intent: "Inspect the source.", controlsJson: JSON.stringify({ source: index }), actionFingerprint: hash(`read ${index}`) });
    await commit({ authority: "runtime", type: "settle_capability_execution", callId: inspector.callId,
      executionId: ledger.current().state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded",
      summary: `Inspected source ${index}.`, exactResult: processResult ? {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed", result: processResult,
      } : { kind: "generic_capability_result_v1", authority: "capability_adapter",
        status: "executed", ok: true, payload: { content: `OMITTED_SOURCE_PAYLOAD_${index}` } } });
  }
  // Exercise a checkpoint that covers selected dependency executions, not the reporter's own receipts.
  if (checkpointSources === "inherited") {
    await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: inspector.callId,
      outcome: "completed", summary: "Collected the four sources." });
    await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", workerSteeringVersion: 0,
      objective: composeRoleCallPlanChildObjective([items[1]!], 8192),
      dependencyResultRefs: [ledger.current().state.results.at(-1)!.resultRef],
      plannerPlan: { mode: "select", itemIds: ["plan-call-1-item-2"] } });
  }
  const head = ledger.current();
  const first = head.state.calls.at(-1)!;
  const sources = projectCanonicalCapabilityResultCompactionSources({ head, callId: inspector.callId });
  expect(sources).toHaveLength(single ? 1 : 4);
  const digests = sources.map(({ sourceRef, sourceFingerprint }) => ({
    sourceRef, sourceFingerprint, digest: shortDigest ? "OK" : `Preserved findings for [${sourceRef}].` +
      (checkpointSources === "inherited" ? " Distinct details of the inspection.".repeat(6) : ""),
  }));
  const store = request.contextCompactionStore!;
  store.registerSources(sources);
  store.commit({
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId, currentRequestFingerprint: hash(request.prompt),
    scopeId: `worker:${first.callId}:request-tool-results`, roleId: "worker", callId: first.callId,
    objectiveFingerprint: hash(first.objective!), sourceRevision: head.revision, contextLane: "role_continuation",
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS, sourceDigests: digests,
    continuation: compactContinuation({ currentState: single ? "One document inspected." : "Four document inspections have settled." }),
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
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", workerSteeringVersion: 0,
    objective: composeRoleCallPlanChildObjective([items[compareIndex]!], 8192), dependencyResultRefs: [firstResult.resultRef],
    plannerPlan: { mode: "select", itemIds: [`plan-call-1-item-${compareIndex + 1}`] } });
  const secondHead = ledger.current();
  if (followUp === "compacted") {
    const second = secondHead.state.calls.at(-1)!;
    const source = createDependencyResultSource(firstResult);
    store.registerSources([source]);
    store.commit({
      ...originalCheckpoint, scopeId: `worker:${second.callId}:request-tool-results`,
      callId: second.callId, objectiveFingerprint: hash(second.objective!), sourceRevision: secondHead.revision,
      sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "All four sources inspected." }],
      continuation: compactContinuation({ currentState: "The inspection is complete." }),
    });
  }
  if (followUp) await settleFixtureExecution(ledger, "Comparison ready.");
  let returned = await returnWorker();
  const secondResult = returned.head.state.results.at(-1)!;
  let followUpHead: typeof head | undefined;
  if (followUp) {
    await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", workerSteeringVersion: 0,
      objective: composeRoleCallPlanChildObjective([items.at(-1)!], 8192),
      dependencyResultRefs: followUp === "relay" ? [secondResult.resultRef] : [firstResult.resultRef, secondResult.resultRef],
      plannerPlan: { mode: "select", itemIds: [`plan-call-1-item-${items.length}`] } });
    followUpHead = ledger.current();
    returned = await returnWorker();
  }
  const supervisor = returned.head.state.calls.find(call => call.callId === returned.head.state.rootCallId)!;
  const resume = projectSupervisorResumeContext(ledger, returned);
  await runSupervisorDecision(request, {
    call: projectSupervisorCallIdentity(returned.head), skillReadHead: returned.head, resume,
    toolResults: projectRequestToolResults({ ledger, head: returned.head, callId: supervisor.callId, modelStep: "supervisor.decision" }),
  });
  expect(invoke.mock.calls.map(([input]) => input.modelStep)).toEqual([
    "worker.decision", "worker.decision", ...(followUp ? ["worker.decision"] : []), "supervisor.decision",
  ]);
  const originalChildren = buildSupervisorContinuationPart({
    resume, currentCallId: supervisor.callId, currentInvocationAttempt: supervisor.activationCount,
    plannedChildren: new Set(supervisor.childCallIds),
  }).messages;
  const [firstInput, secondInput, ...rest] = invoke.mock.calls.map(([input]) => input);
  return { request, ledger, head: returned.head, secondHead, supervisor, firstResult, secondResult, followUpHead,
    followUpInput: followUp ? rest[0] : undefined,
    digests, originalChildren, firstInput: firstInput!, secondInput: secondInput!, supervisorInput: rest.at(-1)! };
}

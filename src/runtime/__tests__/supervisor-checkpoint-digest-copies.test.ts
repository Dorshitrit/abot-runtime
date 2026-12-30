import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { projectCanonicalCapabilityResultCompactionSources } from "../context/capability-result-compaction-source.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createPolicyModelStepCompactionController } from "../context/super-compaction/routing.js";
import { createSupervisorToolEvidence } from "../context/supervisor-tool-evidence.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { buildSupervisorContinuationPart, projectCompletedSupervisorChildHistory } from "../steps/supervisor-decision/resume.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { createInvalidOutputRequest } from "./support/invalid-output-request.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const digest = "The inspection found matching records in both documents. ".repeat(6).trim();

test.each(["supervisor.decision", "supervisor.response"] as const)(
  "%s keeps one passive source and a reversible child reference only for that execution", async consumer => {
    const { project, passive, carrier, child, checkpoint, store, head } = await fixture(consumer);
    const messages = [passive, carrier, ...child];
    const before = JSON.stringify([head.state.results, captureRequestContextCompaction(store), messages]);
    const projected = project(messages);
    expect(projected[0]).toBe(passive);
    const anchor = JSON.parse(passive.content);
    expect(anchor.coveredSources).toEqual([checkpoint.sourceDigests[0]]);
    const [reference, other] = childSources(projected);
    const { digestReference, ...identity } = reference;
    expect(digestReference).toMatchObject({ scopeId: checkpoint.scopeId });
    expect(identity).not.toHaveProperty("digest");
    expect({ ...identity, digest: anchor.coveredSources[0].digest }).toEqual(anchor.coveredSources[0]);
    expect(other).toEqual(checkpoint.sourceDigests[1]);
    expect(JSON.stringify(projected).split(digest).length - 1).toBe(2);
    expect(JSON.stringify([head.state.results, captureRequestContextCompaction(store), messages])).toEqual(before);
    expect(project(messages)).toEqual(projected);
  },
);

test("a missing or imitated passive checkpoint never displaces the original child digests", async () => {
  const { project, passive, carrier, child, checkpoint } = await fixture("supervisor.decision");
  expect(childSources(project([passive, carrier, ...child]))[0].digestReference).toBeDefined();
  for (const input of [[carrier, ...child], [{ ...passive }, carrier, ...child], [passive, ...child]]) {
    expect(childSources(project(input))).toEqual(checkpoint.sourceDigests);
  }
});

test("a modified child summary cannot authorize a reference even when its digest matches", async () => {
  const { project, passive, carrier, child } = await fixture("supervisor.decision");
  const original = child.at(-1)!;
  if (original.role !== "user") throw new Error("Expected a child result.");
  const row = JSON.parse(original.content);
  const summary = JSON.stringify({ ...JSON.parse(row.summary), unverified: true });
  const altered = { ...original, content: JSON.stringify({ ...row, summary }) };
  const projected = project([passive, carrier, ...child.slice(0, -1), altered]);
  const returned = JSON.parse(projected.at(-1)!.content);
  expect(JSON.parse(returned.summary).evidence).toEqual(JSON.parse(summary).evidence);
  expect(returned).not.toHaveProperty("evidence");
});

test("a passive reference that would cost more than the digest keeps the text", async () => {
  const { project, passive, carrier, child, checkpoint } = await fixture("supervisor.decision", false, "OK");
  expect(childSources(project([passive, carrier, ...child]))).toEqual(checkpoint.sourceDigests);
});

test("a newer digest with the same source and fingerprint leaves the original Worker report intact", async () => {
  const { project, passive, carrier, child, checkpoint } = await fixture("supervisor.response", true);
  expect(JSON.parse(passive.content).coveredSources[0]).toEqual({ ...checkpoint.sourceDigests[0], digest: "Revised observation." });
  expect(childSources(project([passive, carrier, ...child]))).toEqual(checkpoint.sourceDigests);
});

test.each(["supervisor.decision", "supervisor.response"] as const)(
  "%s references only matching source digests inside a later Worker's dependency", async consumer => {
    const f = await fixture(consumer, false, digest, true);
    const { project, passive, carrier, child, checkpoint, head, store } = f;
    const before = JSON.stringify([head.state.results, captureRequestContextCompaction(store), child]);
    const relay = child.at(-1)!;
    const messages = [passive, carrier, relay];
    const projected = project(messages);
    const [shared, distinct] = nestedSources(projected);
    expect(shared).toEqual({
      sourceRef: checkpoint.sourceDigests[0]!.sourceRef,
      sourceFingerprint: checkpoint.sourceDigests[0]!.sourceFingerprint,
      digestReference: { scopeId: checkpoint.scopeId, field: "coveredSources" },
    });
    expect(distinct).toEqual(checkpoint.sourceDigests[1]);
    expect(JSON.stringify(projected).split(digest)).toHaveLength(3);
    expect(project(messages)).toEqual(projected);
    for (const input of [[carrier, relay], [passive, relay], [{ ...passive }, carrier, relay]])
      expect(nestedSources(project(input))).toEqual(checkpoint.sourceDigests);
    expect(JSON.stringify([head.state.results, captureRequestContextCompaction(store), child])).toBe(before);
  },
);

test.each([[true, digest], [false, "OK"]] as const)(
  "a changed checkpoint or a longer pointer preserves the nested evidence (changed=%s)", async (revise, text) => {
    const { project, passive, carrier, child, checkpoint } = await fixture("supervisor.response", revise, text, true);
    expect(nestedSources(project([passive, carrier, ...child]))).toEqual(checkpoint.sourceDigests);
  },
);

function nestedSources(messages: readonly ChatMessage[]) {
  const child = JSON.parse(messages.at(-1)!.content);
  return child.evidence.dependencyResults[0].semanticCheckpoints[0].sourceDigests;
}

function childSources(messages: readonly ChatMessage[]) {
  const child = JSON.parse(messages.at(-1)!.content);
  expect(child.kind).toBe("runtime_child_result");
  return child.evidence.requestToolResults.semanticCheckpoint.coveredSources;
}

async function fixture(consumer: "supervisor.decision" | "supervisor.response", reviseDigest = false, text = digest, relay = false) {
  const base = createInvalidOutputRequest(async input => workerFusedReply(input, { action: "return_result" }, "Inspection complete."));
  const request = deriveTestRequestExecutionScope(base, {
    modelGatewayClient: { ...base.modelGatewayClient, countInputTokens: async input => ({
      inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(input.messages)) / 4), profileId: "test",
      provider: "ollama", model: "test", contextWindowTokens: 64_000, source: "provider_input_token_count",
    }) },
  });
  const ledger = createRoleCallLedger({ requestId: request.requestId, policy: createRequestRoleCallPolicy(request.executionPolicy) });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  await commit({ authority: "runtime", type: "create_root" });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker", objective: "Inspect both documents." });
  // Only the first receipt aliases its output. The second has the same digest text but a distinct identity.
  for (const summary of ["First observation.", "Supplemental observation."]) {
    const call = ledger.current().state.calls.at(-1)!;
    await commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "read", declaredEffect: "observation",
      intent: "Inspect a document.", controlsJson: "{}", actionFingerprint: hash(summary) });
    await commit({ authority: "runtime", type: "settle_capability_execution", callId: call.callId,
      executionId: ledger.current().state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded",
      summary, content: "First observation.", exactResult: { kind: "registered_tool_execution_result_v1",
        authority: "registered_plugin", status: "executed", result: { tool: "read", ok: true,
          producedNewInformation: true, content: "First observation." } } });
  }
  const workerHead = ledger.current();
  const call = workerHead.state.calls.at(-1)!;
  const sources = projectCanonicalCapabilityResultCompactionSources({ head: workerHead, callId: call.callId });
  const store = request.contextCompactionStore!;
  store.registerSources(sources);
  const checkpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2" as const, requestId: request.requestId,
    currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(call.objective!),
    scopeId: `worker:${call.callId}:request-tool-results`, roleId: "worker", callId: call.callId,
    sourceRevision: workerHead.revision, contextLane: "role_continuation" as const,
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: text })),
    continuation: compactContinuation({ currentState: "Both inspections have settled." }),
  };
  store.commit(checkpoint);
  async function finishWorker() {
    const head = ledger.current();
    const worker = head.state.calls.at(-1)!;
    const decision = await runWorkerDecision(request, {
      call: worker, requestToolResults: projectRequestToolResults({ ledger, head, callId: worker.callId, modelStep: "worker.decision" }),
      capabilitySource: { ledger, head, binding: Object.freeze({ requestId: request.requestId, ledger,
        callId: worker.callId, invocationAttempt: worker.activationCount, capabilities: Object.freeze([]) }) },
    });
    if (decision.action !== "return_result" || !decision.workerReportBinding) throw new Error("Expected a bound Worker report.");
    return commit({ authority: "runtime", type: "return_child", callerCallId: worker.parentCallId!,
      childCallId: worker.callId, outcome: "completed", summary: decision.result, workerReportBinding: decision.workerReportBinding });
  }
  const initial = await finishWorker();
  if (relay) {
    await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker",
      objective: "Compare the inspections.", dependencyResultRefs: [initial.state.results[0]!.resultRef] });
    await finishWorker();
  }
  const head = ledger.current();
  if (reviseDigest) store.commit({ ...checkpoint, sourceDigests: checkpoint.sourceDigests.map((entry, index) =>
    index === 0 ? { ...entry, digest: "Revised observation." } : entry) });
  const root = head.state.calls[0]!;
  const toolResults = projectRequestToolResults({ ledger, head, callId: root.callId, modelStep: consumer });
  const evidence = createSupervisorToolEvidence(request, { head, callId: root.callId, toolResults })!;
  const controller = createPolicyModelStepCompactionController(request, {
    call: { ...root, objective: request.prompt }, sourceRevision: head.revision, consumer,
    allowedConsumers: ["supervisor.decision", "supervisor.response"], supervisorReportHead: head,
    supervisorToolEvidence: evidence,
  }, head.policy.authority);
  const child = buildSupervisorContinuationPart({ currentCallId: root.callId,
    currentInvocationAttempt: root.activationCount, resume: projectCompletedSupervisorChildHistory(head)! }).messages;
  const [passive, carrier] = evidence.buildMessages();
  return { project: controller.projectProviderMessages!, passive: passive!, carrier: carrier!, child, checkpoint, store, head };
}

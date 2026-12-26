import { createSemanticCompactionSha256Fingerprint as hash } from "../../context/semantic-compaction/contracts.js";
import { buildExecutionCapabilityResultSource } from "../../steps/execution-agent/capability-result-context.js";
import { compactContinuation } from "./semantic-compaction-contract-fixture.js";
import type { ToolExecutionResult } from "../../../capabilities/tool-types.js";
import { observeExternalResult } from "../../adapters/registered-tool-worker-capabilities/result-observer.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./execution-controls-evidence-fixture.js";

export async function createRetainedResultFixture(
  fields: Partial<ToolExecutionResult>, overrides?: Parameters<typeof createControlsEvidenceFixture>[0],
) {
  const fixture = await createControlsEvidenceFixture(overrides);
  const call = activeEvidenceCall(fixture.ledger.current());
  const observed = observeExternalResult({
    status: "executed", effect: "read_only", completionActions: [],
    result: { tool: "arbitrary_plugin_tool", ok: true, content: "", producedNewInformation: true, ...fields },
  }, "read_only").result;
  await fixture.commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
    invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
    intent: "Inspect the report.", controlsJson: "{}" });
  const executionId = fixture.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
  const head = await fixture.commit({ authority: "runtime", type: "settle_capability_execution",
    callId: call.callId, executionId, outcome: observed.outcome,
    summary: observed.summary, exactResult: observed.exactResult });
  return { ...fixture, head, call: activeEvidenceCall(head), executionId };
}

export function saveDigest(f: Awaited<ReturnType<typeof createRetainedResultFixture>>, requestId = f.request.requestId, digest = "Report inspected.") {
  const store = f.request.contextCompactionStore!;
  const source = buildExecutionCapabilityResultSource(f.head, f.head.state.capabilityExecutions[0]!);
  const scopeId = `role:supervisor:${f.call.callId}:continuation`;
  store.registerSources([source]);
  store.commit({ kind: "runtime_semantic_compaction_checkpoint_v2", scopeId, requestId,
    roleId: f.call.roleId, callId: f.call.callId, sourceRevision: f.head.revision,
    currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(f.request.prompt),
    contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
    sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest }],
    continuation: compactContinuation({ currentState: "Report inspected.", nextStep: "Verify the diagnostic." }) });
  return store.get(scopeId);
}

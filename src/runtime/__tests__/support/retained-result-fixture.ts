import type { ToolExecutionResult } from "../../../capabilities/tool-types.js";
import { observeExternalResult } from "../../adapters/registered-tool-worker-capabilities/result-observer.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./execution-controls-evidence-fixture.js";

export async function createRetainedResultFixture(fields: Partial<ToolExecutionResult>) {
  const fixture = await createControlsEvidenceFixture();
  const call = activeEvidenceCall(fixture.ledger.current());
  const observed = observeExternalResult({
    status: "executed", effect: "read_only", completionActions: [],
    result: { tool: "arbitrary_plugin_tool", ok: true, output: "", producedNewInformation: true, ...fields },
  }, "read_only", true).result;
  await fixture.commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
    invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
    intent: "Inspect the report.", controlsJson: "{}" });
  const executionId = fixture.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
  const head = await fixture.commit({ authority: "runtime", type: "settle_capability_execution",
    callId: call.callId, executionId, outcome: observed.outcome, observedEffect: observed.observedEffect,
    summary: observed.summary, exactResult: observed.exactResult });
  return { ...fixture, head, call: activeEvidenceCall(head), executionId };
}

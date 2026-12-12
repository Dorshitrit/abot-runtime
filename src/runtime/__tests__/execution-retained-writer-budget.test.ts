import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { estimateMessageTokens } from "../context/token-estimator.js";
import { resolveModelContextBudget } from "../model/model-context-budget.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { resolveExecutionResultBudget } from "../steps/execution-agent/capability-result-budget.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { listRetainedResultRanges } from "../steps/execution-agent/result-range-source.js";
import { runExecutionAgentResponse } from "../steps/execution-agent/response-run.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

const lookupKind = "runtime_retained_result_lookup_v1";
const line = "Verified dependency mismatch: " + "0123456789".repeat(1_495) + " END\n";
const expectedAnswer = "Verified dependency mismatch";

test.for([8_192, 32_000])("a %i-token response author admits a line selected by the 32K decision", async (window, context) => {
  const f = await createControlsEvidenceFixture({
    prompt: "State the verified diagnostic from the second line.",
    modelPolicy: { providers: { openai: { type: "openai" } },
      profiles: {
        decision: { provider: "openai", model: "decision", contextWindowTokens: 32_000,
          context: { tokenEstimation: { asciiCharactersPerToken: 4 } } },
        writer: { provider: "openai", model: "writer", contextWindowTokens: window,
          context: { tokenEstimation: { asciiCharactersPerToken: 2 } } },
      }, defaults: { profileId: "decision", steps: { "execution.response": "writer" } } },
  });
  f.countInputTokens.mockResolvedValue(undefined);
  const initial = activeEvidenceCall(f.ledger.current());
  await f.commit({ authority: "active_role", type: "begin_capability_execution", callId: initial.callId,
    invocationAttempt: initial.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
    intent: "Inspect the diagnostic.", controlsJson: "{}" });
  const executionId = f.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
  const receipt = observeExternalResult({ status: "executed", effect: "read_only", completionActions: [],
    result: { tool: "reader", ok: true, output: "Collected.", stdout: "p".repeat(65_536),
      stderr: "header\n" + line + "footer", producedNewInformation: true } }, "read_only", true).result;
  const head = await f.commit({ authority: "runtime", type: "settle_capability_execution", callId: initial.callId,
    executionId, outcome: receipt.outcome, observedEffect: receipt.observedEffect, summary: receipt.summary, exactResult: receipt.exactResult });
  const call = activeEvidenceCall(head);
  const source = buildExecutionCapabilityResultSource(head, head.state.capabilityExecutions[0]!);
  const store = f.request.contextCompactionStore!;
  const scopeId = `role:supervisor:${call.callId}:continuation`;
  store.registerSources([source]);
  store.commit({ kind: "runtime_semantic_compaction_checkpoint_v2", scopeId, requestId: f.request.requestId,
    roleId: call.roleId, callId: call.callId, sourceRevision: head.revision,
    currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(f.request.prompt),
    contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
    sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Diagnostic collected." }],
    continuation: compactContinuation({ currentState: "Source collected.", nextStep: "Respond with the verified diagnostic." }) });
  const originalCheckpoint = store.get(scopeId);
  const [result] = listRetainedResultRanges(head, call, resolveExecutionResultBudget(f.request));
  const selection = { resultRef: result!.resultRef, field: "stderr" as const, startLine: 1, endLine: 1 };
  const steeringSnapshot = f.steering.snapshot();
  selectRetainedResultView(f.request, call, steeringSnapshot.version, { action: "read_result_lines", ...selection }, head);
  const selected = projectLookupEvidence(f.request, head, call, steeringSnapshot.version, "decision").latest!;
  expect(JSON.parse(selected.content)).toMatchObject({ text: line, truncated: false });
  const budget = resolveModelContextBudget({ ...f.request, modelStep: "execution.response" });
  const available = assessRequestMessagesBudget({ messages: [], budget }).budget.availableInputTokens;
  if (window === 8_192) expect(estimateMessageTokens(selected, budget.tokenEstimation)).toBeGreaterThan(available);

  f.invoke.mockImplementation(async invocation => {
    expect(invocation.modelStep).toBe("execution.response");
    const wire = invocation.messages as ChatMessage[];
    const measured = assessRequestMessagesBudget({ messages: wire, budget });
    expect(measured.fits).toBe(true);
    const visible = runtimeCapsule(wire, lookupKind);
    expect(visible).toMatchObject({ authority: "canonical_role_call_ledger", selection, status: "read",
      executionId, capabilityId: "evidence.read", resultRef: result!.resultRef, field: "stderr", startLine: 1, endLine: 1, totalLines: 3,
      truncated: window === 8_192 });
    const actual = visible!.text as string;
    expect(actual).toContain(expectedAnswer);
    expect(line.slice(0, actual.length)).toBe(actual);
    if (window === 8_192) expect(actual.length).toBeLessThan(line.length);
    else expect(actual).toBe(line);
    await context.annotate(`Writer input ${measured.budget.estimatedInputTokens}/${available} tokens; retained ${actual.length}/${line.length} characters.`);
    return { text: actual.slice(0, expectedAnswer.length), meta: {} };
  });
  expect(await runExecutionAgentResponse(f.request, { head, call, steeringSnapshot })).toBe(expectedAnswer);
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(f.ledger.current()).toBe(head);
  expect(store.get(scopeId)).toBe(originalCheckpoint);
  expect(projectLookupEvidence(f.request, head, call, steeringSnapshot.version, "decision").latest).toBe(selected);
});

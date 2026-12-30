import { afterEach, beforeEach, expect, test } from "vitest";
import { projectCanonicalRequestToolResult } from "../context/canonical-capability-result.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { readInvalidOutputCapsules } from "./support/invalid-output-request.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const SEARCH_BODY = "FIRST_SEARCH_EXACT_MATCH";
const DIGEST = "The initial search found one match.";

async function searchHandoff(compacted: boolean) {
  const f = await createWorkerControlsFixture([STAGED_CAPABILITY], undefined, 64_000);
  const { request, ledger, invoke } = f;
  const runWorker = (objective: string) => {
    const expectedHead = ledger.current();
    return request.executionPolicy.roleExecutors.invokeChild({
      requestId: request.requestId, context: request, ledger, expectedHead, callerCall: expectedHead.state.calls[0]!,
      roleId: "worker", objective, workerSteeringVersion: 0, turnCount: expectedHead.state.calls.length,
    });
  };
  function search(query: string) {
    const selection = { action: "invoke_capability", capabilityId: STAGED_CAPABILITY.capabilityId,
      intent: "Search the assigned source.", operationObjective: "Find the requested match." };
    invoke.mockImplementationOnce(async input => workerFusedReply(input, selection))
      .mockResolvedValueOnce({ text: JSON.stringify({ decision: { action: "invoke_capability", controls: { query } } }), meta: {} })
      .mockImplementationOnce(async input => workerFusedReply(input,
        { action: "return_failure", reason: "The second source is unavailable." }, "One source was searched."));
  }
  f.execute.mockResolvedValueOnce({
    outcome: "succeeded",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "fixture_search", ok: true, producedNewInformation: true,
        summary: "One candidate matched.", content: SEARCH_BODY } },
  });
  search("first");
  await runWorker("Find and verify a match across two sources.");
  const initial = ledger.current();
  const first = initial.state.results[0]!;
  const producer = initial.state.calls.at(-1)!;
  const execution = initial.state.capabilityExecutions[0]!;
  const exact = projectCanonicalRequestToolResult(initial, execution);
  expect(exact).toMatchObject({ outcome: "succeeded", adapterResult: { result: { content: SEARCH_BODY } } });
  expect(first.outcome).toBe("failed");
  expect(first.workerReportBinding).toBeUndefined();

  invoke.mockImplementationOnce(async input => workerFusedReply(input,
    { action: "return_result" }, "The first source has a match."));
  await runWorker("Summarize the available search evidence.");
  const relay = ledger.current().state.results[1]!;
  const reference = { kind: "worker_result_summary", resultRef: first.resultRef,
    producerCallId: first.producerCallId, summaryFingerprint: hash(first.summary) };
  expect(relay.workerReportBinding?.dependencies).toContainEqual({
    resultRef: first.resultRef, producerCallId: first.producerCallId, summaryFingerprint: reference.summaryFingerprint,
  });
  const original = JSON.parse(relay.summary).evidence.dependencyResults[0];
  expect(original.summaryReference).toEqual(reference);
  expect(original.observations).toEqual([exact]);

  // Admit a checkpoint only for the final consumer. The relay saw the complete observation.
  if (compacted) {
    const store = request.contextCompactionStore!;
    const source = createCapabilityResultCompactionSource(projectCanonicalRequestToolResult(initial, execution, "storage"));
    store.registerSources([source]);
    store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", requestId: request.requestId,
      currentRequestFingerprint: hash(request.prompt), roleId: "worker", callId: producer.callId,
      objectiveFingerprint: hash(producer.objective!), sourceRevision: initial.revision, contextLane: "role_continuation",
      scopeId: `worker:${producer.callId}:request-tool-results`,
      allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: DIGEST }],
      continuation: compactContinuation({ currentState: DIGEST, evidenceRefs: [execution.executionId] }),
    });
  }
  invoke.mockClear();
  search("follow-up");
  await runWorker("Cross-check the two prior results with a new search.");
  const final = ledger.current().state;
  expect(final.calls.at(-1)!.dependencyResultRefs).toEqual([first.resultRef, relay.resultRef]);
  expect(final.results[1]!.summary).toBe(relay.summary);
  expect(projectCanonicalRequestToolResult(ledger.current(), final.capabilityExecutions[0]!)).toEqual(exact);
  const inputs = invoke.mock.calls.slice(0, 2).map(([input]) => input);
  expect(inputs.map(input => input.modelStep)).toEqual(["worker.decision", "capability.controls"]);
  return { inputs, first, relay, exact, original };
}

test.each([false, true])("the Worker and Controls retain one complete search observation (direct checkpoint=%s)", async compacted => {
  const { inputs, first, relay, exact, original } = await searchHandoff(compacted);
  for (const input of inputs) {
    const [assignment] = readInvalidOutputCapsules(input, "runtime_worker_assignment");
    const previous = readInvalidOutputCapsules(input, "runtime_request_tool_results_v1")
      .find(packet => packet.source === "previous_worker");
    const direct = assignment!.dependencyResults[0];
    const report = input.modelStep === "worker.decision" ? previous!.dependencyResults[0] : assignment!.dependencyResults[1];
    expect(JSON.stringify(input.messages)).not.toContain("producerObjective");
    expect(direct.summary).toBe("The second source is unavailable.");
    expect(JSON.parse(report.summary).modelFindings.text).toBe("The first source has a match.");
    expect(direct).toMatchObject({ resultRef: first.resultRef, producerCallId: first.producerCallId, outcome: "failed" });
    expect(report).toMatchObject({ resultRef: relay.resultRef, producerCallId: relay.producerCallId });
    const nested = report.evidence.dependencyResults[0];
    if (compacted) {
      expect(direct.observations).toBeUndefined();
      expect(direct.semanticCheckpoints[0].sourceDigests[0].digest).toBe(DIGEST);
      expect(nested).toEqual(original);
    } else {
      expect(direct.observations).toEqual([exact]);
      const { observations: _copy, ...reference } = original;
      expect(nested).toEqual(reference);
    }
    expect(JSON.stringify(input.messages).split(SEARCH_BODY)).toHaveLength(2);
  }
});

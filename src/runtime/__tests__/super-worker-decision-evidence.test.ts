import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildRequestToolResultsMessage, type RequestToolResultsView } from "../context/request-tool-results.js";
import { readBoundRequestToolResultsView } from "../context/request-tool-results-message-binding.js";
import { projectWorkerDecisionEvidence } from "../context/super-worker-decision-evidence.js";
import { projectToolMediaMessages } from "../context/tool-media-projection.js";
import type { RoleCallFrame } from "../orchestration/role-calls/contracts.js";

const call: RoleCallFrame = {
  callId: "second", parentCallId: "parent", roleId: "worker", depth: 2, objective: "Compare two readings.",
  dependencyResultRefs: ["result-1"], status: "active", childCallIds: [], activationCount: 2, resultRef: null,
};
const assignment = {
  kind: "runtime_worker_assignment", callId: call.callId, invocationAttempt: 2, objective: call.objective,
};
const prior = {
  kind: "runtime_request_tool_results_v1", authority: "reference_data",
  sourceRevision: 4, coverage: { kind: "call", callId: "first" },
  results: [{ executionId: "obs-1", callId: "first", summary: "Initial reading." }],
};
const dependency = {
  resultRef: "result-1", producerCallId: "first", roleId: "worker", summary: "Previous judgment.",
  evidence: { requestToolResults: prior, dependencyResults: [], checkpoints: [{ scopeId: "prior" }] },
};
const view: RequestToolResultsView = {
  sourceRevision: 7, scope: { kind: "call", callId: call.callId },
  results: [{ executionId: "obs-2", callId: call.callId, invocationAttempt: 1, capabilityId: "observe",
    declaredEffect: "observation", outcome: "succeeded", observedEffect: "observation", summary: "Second reading." }],
};
const task = (row: unknown): ChatMessage => ({
  role: "user", content: JSON.stringify({ ...assignment, dependencyResults: [row] }),
});

test("the decision receives the same data in assignment, prior evidence and current evidence order", () => {
  const original = task(dependency);
  const own = buildRequestToolResultsMessage(view);
  const tail: ChatMessage = { role: "system", content: "schema" };
  const messages = [original, own, tail];
  const before = JSON.stringify(messages);
  const result = projectWorkerDecisionEvidence(messages, call);
  const { requestToolResults, ...evidence } = dependency.evidence;
  expect(result.slice(0, 3).map(m => JSON.parse(m.content))).toEqual([
    assignment,
    { source: "previous_worker", dependencyResults: [{ ...dependency, evidence }], ...requestToolResults },
    { source: "current_worker", ...JSON.parse(own.content) },
  ]);
  expect(result[3]).toBe(tail);
  expect(readBoundRequestToolResultsView(result[1]!)).toBeUndefined();
  expect(readBoundRequestToolResultsView(result[2]!)).toBe(view);
  expect(JSON.stringify(messages)).toBe(before);
  expect(projectWorkerDecisionEvidence(result, call)).toBe(result);
});

test("unrelated, compacted or unassigned evidence is not expanded or attributed to this Worker", () => {
  const shared = buildRequestToolResultsMessage({ sourceRevision: 7, results: view.results });
  const messages = [task(dependency), shared];
  expect(projectWorkerDecisionEvidence(messages, call).at(-1)).toBe(shared);
  expect(projectWorkerDecisionEvidence(messages, { ...call, activationCount: 3 })).toBe(messages);
  expect(projectWorkerDecisionEvidence(messages, { ...call, dependencyResultRefs: ["other"] })).toBe(messages);
  const compacted = [task({ ...dependency, evidence: undefined, summaryProjection: { kind: "semantic_checkpoint" } })];
  expect(projectWorkerDecisionEvidence(compacted, call)).toBe(compacted);
});

test("moving inherited tool data does not hydrate media belonging to another call", () => {
  const adapterResult = { kind: "registered_tool_execution_result_v1", result: { media: [{ id: "inherited" }] } };
  const requestToolResults = { ...prior, results: [{ ...prior.results[0], adapterResult }] };
  const message = task({ ...dependency, evidence: { requestToolResults } });
  const messages = projectWorkerDecisionEvidence([message], call);
  expect(JSON.parse(messages[1]!.content).results).toEqual(requestToolResults.results);
  expect(projectToolMediaMessages({ messages, modelStep: "worker.decision", supportsImages: true })).toEqual(messages);
});

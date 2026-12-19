import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { CapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { assessRoleOperationSupervisionAttempt, createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { buildCompactedRequestToolResultsMessage, buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { readSuperWorkerCompactionSidecar } from "../context/super-worker-compaction-sidecar.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "../context/request-tool-results-message-binding.js";
import { buildImmediateOperationSupervisionEvidenceMessage } from "../context/operation-supervision-evidence.js";
import { projectOperationSupervisionEvidenceClosure } from "../context/operation-supervision-evidence-projection.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/store.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createAdmissionFixture } from "./support/compaction-admission-fixture.js";
import { commit } from "./support/super-mixed-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const OUTPUT = "WORKER_EXACT_OUTPUT:" + "observed detail ".repeat(30).trim();
const REFERENCE = "Independent supplementary reference.";
const PROMPT = "Read the assigned evidence.";

test("a bound Worker and the compactor receive one exact output and an independent assessment", async () => {
  const f = await fixture();
  expect(readSuperWorkerCompactionSidecar(f.view)).toBeDefined();
  const before = JSON.stringify({ head: f.head, results: f.view.results, sources: f.sources });
  const message = buildRequestToolResultsMessage(f.view);
  const results = readPacket(message).results;
  expect(results).toHaveLength(2);
  for (const [index, result] of results.entries()) {
    const canonical = f.view.results[index]!;
    expect(result).toEqual(canonical);
    expect(result).not.toHaveProperty("summary");
    expect(result.assessment).toEqual({ content: REFERENCE });
    expect(JSON.stringify(result).split(OUTPUT)).toHaveLength(2);
    expect(canonical).not.toHaveProperty("summary");
  }
  expect(buildRequestToolResultsMessage(f.view).content).toBe(message.content);
  expect(JSON.stringify({ head: f.head, results: f.view.results, sources: f.sources })).toBe(before);
  for (const source of f.sources) {
    expect(JSON.parse(source.content)).not.toHaveProperty("summary");
    expect(JSON.parse(source.content).adapterResult.result.content).toBe(OUTPUT);
    expect(source.sourceFingerprint).toBe(hash(source.content));
  }
});

test("supplementary summaries and generic result envelopes stay visible", async () => {
  const supplementary = await fixture({ summary: "Additional outcome: verification is pending." });
  for (const result of readPacket(buildRequestToolResultsMessage(supplementary.view)).results)
    expect(result.assessment).toEqual({ content: REFERENCE, summary: "Additional outcome: verification is pending." });
  const generic = await fixture({ generic: true });
  for (const result of readPacket(buildRequestToolResultsMessage(generic.view)).results) {
    expect(result.adapterResult.payload.content).toBe(OUTPUT);
    expect(result.assessment).toEqual({ content: REFERENCE });
  }
});

test.each([
  { name: "leading output whitespace", content: ` ${OUTPUT}`, summary: OUTPUT },
  { name: "trailing output whitespace", content: `${OUTPUT}\n`, summary: OUTPUT },
  { name: "near-equal summary", content: OUTPUT, summary: `${OUTPUT}.` },
])("preserves the producer's bytes and retains only independent claims with $name", async (options) => {
  const f = await fixture(options);
  for (const result of readPacket(buildRequestToolResultsMessage(f.view)).results) {
    expect(result).not.toHaveProperty("summary");
    expect(result.assessment).toEqual(options.summary === OUTPUT
      ? { content: REFERENCE }
      : { content: REFERENCE, summary: options.summary });
    expect(result.adapterResult.result.content).toBe(options.content);
  }
});

test("summary-only cross-call consumers and unbound builders retain their summary", async () => {
  const f = await fixture();
  const rootView = projectRequestToolResults({
    ledger: f.ledger, head: f.head, callId: f.head.state.rootCallId!, modelStep: "supervisor.decision",
  });
  expect(readSuperWorkerCompactionSidecar(rootView)).toBeUndefined();
  for (const result of readPacket(buildRequestToolResultsMessage(rootView)).results) {
    expect(result.summary).toBe(OUTPUT);
    expect(result).not.toHaveProperty("assessment");
    expect(result).not.toHaveProperty("adapterResult");
    expect(result).not.toHaveProperty("content");
  }
  const unbound = { sourceRevision: f.view.sourceRevision, results: f.view.results };
  expect(readSuperWorkerCompactionSidecar(unbound)).toBeUndefined();
  expect(readPacket(buildRequestToolResultsMessage(unbound)).results).toEqual(f.view.results);
});

test.each([false, true])("provider count and delivery use the bound results unchanged without a Worker sidecar (compacted %s)", async compacted => {
  const f = await fixture();
  const view = { sourceRevision: f.view.sourceRevision, results: f.view.results };
  expect(readSuperWorkerCompactionSidecar(view)).toBeUndefined();
  const source = compacted
    ? buildCompactedRequestToolResultsMessage(view, checkpointForFirstResult(f).checkpoint)
    : buildRequestToolResultsMessage(view);
  const original = readPacket(source);
  expect(original.results).toHaveLength(compacted ? 1 : 2);
  expect(original.results[0]).not.toHaveProperty("summary");
  expect(original.results).toEqual(compacted ? view.results.slice(1) : view.results);
  expect(readPacket(await deliverControls(source))).toEqual(original);
  expect(view.results.map(createCapabilityResultCompactionSource)).toEqual(f.sources);
});

test("controls receive exact CRLF output and its independent LF assessment without event preview repetition", async () => {
  const lines = ["Receipt 🧾", OUTPUT, "End of observation."];
  const output = lines.join("\r\n");
  const summary = lines.join("\n");
  const f = await fixture({ content: output, summary, preview: OUTPUT });
  const source = buildRequestToolResultsMessage({ sourceRevision: f.view.sourceRevision, results: f.view.results });
  const delivered = await deliverControls(source);
  const packet = readPacket(delivered);
  expect(packet.results).toHaveLength(2);
  for (const row of packet.results) {
    const visible = row.adapterResult.result;
    expect(visible.content).toBe(output);
    expect(visible.data.eventMeta).toEqual({ channel: "stdout" });
    expect(row).not.toHaveProperty("summary");
    expect(row.assessment).toEqual({ content: REFERENCE, summary });
  }
  expect((await deliverControls(delivered)).content).toBe(delivered.content);
  expect(f.view.results.map(createCapabilityResultCompactionSource)).toEqual(f.sources);
});

test("controls receive an independent assessment alongside uncovered output and leave the checkpoint intact", async () => {
  const removed = "Additional details. ".repeat(18) + "\n";
  const summary = [OUTPUT, "Final " + OUTPUT].join("\n");
  const output = [OUTPUT, removed + "Final " + OUTPUT].join("\n");
  const f = await fixture({ content: output, summary });
  const view = { sourceRevision: f.view.sourceRevision, results: f.view.results };
  const source = buildCompactedRequestToolResultsMessage(view, checkpointForFirstResult(f).checkpoint);
  const packet = readPacket(await deliverControls(source));
  expect(packet.semanticCheckpoint).toEqual(readPacket(source).semanticCheckpoint);
  expect(packet.results).toHaveLength(1);
  const [row] = packet.results;
  expect(row.executionId).toBe(view.results[1]!.executionId);
  const visible = row.adapterResult.result.content;
  expect(visible).toBe(output);
  expect(row).not.toHaveProperty("summary");
  expect(row.assessment).toEqual({ content: REFERENCE, summary });
  expect(view.results.map(createCapabilityResultCompactionSource)).toEqual(f.sources);
});

test("controls retain a distinct summary and a preview with additional text", async () => {
  const summary = "Independent verification remains pending.";
  const preview = OUTPUT + "\nWarning: output was truncated.";
  const f = await fixture({ summary, preview });
  const source = buildRequestToolResultsMessage({ sourceRevision: f.view.sourceRevision, results: f.view.results });
  expect(readPacket(await deliverControls(source)).results).toEqual(f.view.results);
});

test("controls drop represented previews even when the Worker already omitted its summary", async () => {
  const f = await fixture({ preview: OUTPUT });
  const source = buildRequestToolResultsMessage(f.view);
  for (const row of readPacket(source).results) {
    expect(row).not.toHaveProperty("summary");
    expect(row.adapterResult.result.data.eventMeta.outputPreview).toBe(OUTPUT);
  }
  const packet = readPacket(await deliverControls(source));
  expect(packet.results).toHaveLength(2);
  for (const row of packet.results) {
    expect(row).not.toHaveProperty("summary");
    expect(row.adapterResult.result.content).toBe(OUTPUT);
    expect(row.adapterResult.result.data.eventMeta).toEqual({ channel: "stdout" });
  }
  expect(f.view.results.map(createCapabilityResultCompactionSource)).toEqual(f.sources);
});

async function deliverControls(source: ChatMessage): Promise<ChatMessage> {
  const view = readBoundRequestToolResultsView(source);
  expect(view).toBeDefined();
  const original = source.content;
  const imitation: ChatMessage = { role: "user", content: original };
  const modelStep = "capability.controls";
  const h = createAdmissionFixture({ modelStep, counts: [1_000] });
  await h.invoker.invoke({
    modelStep, messages: [imitation, source], timeoutReason: "controls_timeout", accept: text => text,
  });
  expect(h.countInputTokens).toHaveBeenCalledOnce();
  expect(h.invoke).toHaveBeenCalledOnce();
  const [counted, delivered] = [...h.countInputTokens.mock.calls, ...h.invoke.mock.calls].map(([input]) => {
    const messages = input.messages as ChatMessage[];
    const bound = messages.filter(message => readBoundRequestToolResultsView(message) === view);
    expect(bound).toHaveLength(1);
    expect(messages.filter(message => !readBoundRequestToolResultsView(message) && message.content === original))
      .toEqual([imitation]);
    return bound[0]!;
  });
  expect(counted!.content).toBe(delivered!.content);
  expect(source.content).toBe(original);
  return delivered!;
}

test("restored canonical receipts and source hashes stay exact while the fresh uncovered result stays single-copy", async () => {
  const f = await fixture({ park: true });
  const { store, checkpoint } = checkpointForFirstResult(f);
  const snapshot = JSON.parse(JSON.stringify(captureRequestContextCompaction(store)));
  const savedLedger = JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(f.ledger)));
  const restoredLedger = restoreRoleCallLedgerCheckpoint(savedLedger, {
    requestId: f.head.state.requestId, policy: f.head.policy,
  });
  const restoredStore = restoreRequestContextCompaction(snapshot);
  const restoredHead = restoredLedger.current();
  const restoredView = projectRequestToolResults({
    ledger: restoredLedger, head: restoredHead, callId: f.call.callId, modelStep: "worker.decision",
  });
  expect(restoredView.results).toEqual(f.view.results);
  expect(restoredView.results.map(createCapabilityResultCompactionSource)).toEqual(f.sources);
  const message = buildCompactedRequestToolResultsMessage(restoredView, checkpoint, {
    requestId: f.head.state.requestId, prompt: PROMPT, head: restoredHead, store: restoredStore,
  });
  const packet = readPacket(message);
  expect(packet.semanticCheckpoint.coveredResults).toHaveLength(1);
  expect(packet.semanticCheckpoint.coveredResults[0]).toMatchObject({
    executionId: f.view.results[0]!.executionId,
    sourceFingerprint: f.sources[0]!.sourceFingerprint,
  });
  expect(packet.semanticCheckpoint.coveredResults[0]).not.toHaveProperty("summary");
  expect(packet.semanticCheckpoint.coveredResults[0]).not.toHaveProperty("adapterResult");
  expect(packet.results).toHaveLength(1);
  expect(packet.results[0]).toEqual(f.view.results[1]);
  expect(JSON.stringify(packet.results[0]).split(OUTPUT)).toHaveLength(2);
  expect(captureRequestContextCompaction(restoredStore)).toEqual(snapshot);
  expect(captureRoleCallLedgerCheckpoint(restoredLedger)).toEqual(savedLedger);
  expect(restoredStore.materializeSource(f.sources[0]!.sourceRef, f.sources[0]!.sourceFingerprint)).toEqual(f.sources[0]);
});

test.each(["warning", "intervened"])("restores a parked Worker with a prior two-result %s", async stage => {
  const f = await fixture({ park: true });
  const checkpoint = JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(f.ledger)));
  const expected = { requestId: f.head.state.requestId, policy: f.head.policy };
  const { operationSupervision, calls, capabilityExecutions } = checkpoint.state;
  const [entry] = operationSupervision.entries;
  expect(entry).toMatchObject({ stage: "tracking", matchingOutcomeCount: 2 });
  entry.stage = stage;
  if (stage === "intervened") {
    // The old guard consumed one activation without executing the third read.
    const worker = calls.at(-1);
    const { stage: _, ...origin } = entry;
    const record = { ...origin, interventionCount: 1, interventionCallId: worker.callId,
      interventionInvocationAttempt: worker.activationCount };
    operationSupervision.interventions.push(record);
    Object.assign(entry, record);
    worker.activationCount++;
    capabilityExecutions.at(-1).invocationAttempt++;
    checkpoint.revision++;
  }
  const restored = restoreRoleCallLedgerCheckpoint(checkpoint, expected).current().state;
  expect(restored.capabilityExecutions).toEqual(capabilityExecutions);
  expect(restored.operationSupervision.entries[0]).toMatchObject({
    stage: stage === "warning" ? "tracking" : "intervened", matchingOutcomeCount: 2,
  });
  const decision = assessRoleOperationSupervisionAttempt({
    state: restored.operationSupervision, callId: f.call.callId,
    invocationAttempt: calls.at(-1).activationCount + 1,
    capabilityId: entry.capabilityId, actionFingerprint: entry.actionFingerprint,
  });
  expect(decision.disposition).toBe(stage === "warning" ? "execute" : "reject");
  expect(entry.stage).toBe(stage);
  entry.originExecutionId = "capability-execution-1";
  expect(() => restoreRoleCallLedgerCheckpoint(checkpoint, expected)).toThrow("role_call_checkpoint_state_invalid");
});

test("supervision closure accepts an exact result without an outer summary", async () => {
  const f = await fixture({ reads: 3 });
  const message = buildRequestToolResultsMessage(f.view);
  expect(readPacket(message).results.at(-1)).not.toHaveProperty("summary");
  const notice = buildImmediateOperationSupervisionEvidenceMessage(f.head, f.call)!;
  const messages = projectOperationSupervisionEvidenceClosure([message, notice], supervisionContext(f));
  expect(messages[0]).toBe(message);
  expect(readPacket(messages[1]!).entries[0].evidence).toEqual({
    kind: "existing_exact_capability_result_lane", executionId: f.view.results.at(-1)!.executionId,
  });
  expect(projectOperationSupervisionEvidenceClosure(messages, supervisionContext(f))).toEqual(messages);
});

test.each(["add outer summary", "omit assessment summary"])("supervision rejects a changed exact result (%s)", async change => {
  const f = await fixture({ reads: 3, summary: "Independent verification remains pending." });
  const message = buildRequestToolResultsMessage(f.view);
  const packet = readPacket(message);
  if (change === "add outer summary") packet.results.at(-1)!.summary = OUTPUT;
  else delete packet.results.at(-1)!.assessment.summary;
  const malformed = bindRequestToolResultsMessage(f.view, JSON.stringify(packet));
  const notice = buildImmediateOperationSupervisionEvidenceMessage(f.head, f.call)!;
  expect(() => projectOperationSupervisionEvidenceClosure([malformed, notice], supervisionContext(f)))
    .toThrow("operation_supervision_evidence_exact_lane_invalid");
});

test("supervision closure rejects tampered output even when the original summary was omitted", async () => {
  const f = await fixture({ reads: 3 });
  const packet = readPacket(buildRequestToolResultsMessage(f.view));
  expect(packet.results.at(-1)).not.toHaveProperty("summary");
  packet.results.at(-1)!.adapterResult.result.content = "Different evidence.";
  const malformed = bindRequestToolResultsMessage(f.view, JSON.stringify(packet));
  const notice = buildImmediateOperationSupervisionEvidenceMessage(f.head, f.call)!;
  expect(() => projectOperationSupervisionEvidenceClosure([malformed, notice], supervisionContext(f)))
    .toThrow("operation_supervision_evidence_exact_lane_invalid");
});

function readPacket(message: ChatMessage) {
  return JSON.parse(message.content);
}

function supervisionContext(f: Awaited<ReturnType<typeof fixture>>) {
  return { requestId: f.head.state.requestId, call: f.call, sourceRevision: f.head.revision,
    consumer: "worker.decision" as const };
}

function checkpointForFirstResult(f: Awaited<ReturnType<typeof fixture>>) {
  const source = f.sources[0]!;
  const store = createRequestContextCompactionStore();
  store.registerSources([source]);
  const checkpoint: SemanticCompactionCheckpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2",
    requestId: f.head.state.requestId, currentRequestFingerprint: hash(PROMPT),
    roleId: "worker", callId: f.call.callId, objectiveFingerprint: hash(f.call.objective!),
    contextLane: "role_continuation", scopeId: `worker:${f.call.callId}:request-tool-results`,
    sourceRevision: f.firstRevision,
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
    sourceDigests: [{ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint,
      digest: "Earlier result was observed; verification remains pending." }],
    continuation: createSuperContinuation("Preserve the previous partial observation."),
  };
  store.commit(checkpoint);
  return { store, checkpoint };
}

async function fixture(options: {
  summary?: string; content?: string; preview?: string; generic?: boolean; park?: boolean; reads?: number;
} = {}) {
  const ledger = createRoleCallLedger({
    requestId: "worker-summary-projection",
    policy: { limits: { maxDepth: 12, maxCalls: 48, maxCapabilityExecutions: 96,
      maxObjectiveChars: 8192, maxResultChars: 8192, maxResponseChars: 65536 } },
  });
  await commit(ledger, { authority: "runtime", type: "create_root" });
  await commit(ledger, { authority: "active_role", type: "open_child",
    callerCallId: "call-1", roleId: "worker", objective: PROMPT });
  let firstRevision = 0;
  for (let index = 0; index < (options.reads ?? 2); index++) {
    const call = ledger.current().state.calls.at(-1)!;
    await commit(ledger, {
      authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "files.read", declaredEffect: "observation",
      intent: "Read the assigned evidence.", controlsJson: '{"path":"evidence.txt"}',
      actionFingerprint: hash("same accepted observation"),
    });
    const exactResult: CapabilityAdapterResult = options.generic
      ? { kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed",
          ok: true, payload: { content: options.content ?? OUTPUT } }
      : { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
          result: { ok: true, tool: "files.read", content: options.content ?? OUTPUT, producedNewInformation: true,
            ...(options.preview === undefined ? {} : { data: { eventMeta: { outputPreview: options.preview, channel: "stdout" } } }) } };
    await commit(ledger, {
      authority: "runtime", type: "settle_capability_execution", callId: call.callId,
      executionId: ledger.current().state.capabilityExecutions.at(-1)!.executionId,
      outcome: "succeeded", observedEffect: "observation", outcomeFingerprint: "succeeded",
      summary: options.summary ?? OUTPUT, content: REFERENCE, exactResult,
    });
    if (index === 0) firstRevision = ledger.current().revision;
  }
  if (options.park) {
    const call = ledger.current().state.calls.at(-1)!;
    await commit(ledger, {
      authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "files.read", declaredEffect: "observation",
      intent: "Read the next evidence.", controlsJson: '{"path":"next.txt"}',
      actionFingerprint: hash("next accepted observation"),
    });
  }
  const head = ledger.current();
  const call = head.state.calls.at(-1)!;
  const view = projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" });
  const sources = view.results.map(createCapabilityResultCompactionSource);
  return { ledger, head, call, view, sources, firstRevision };
}

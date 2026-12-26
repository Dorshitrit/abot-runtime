import { expect, test } from "vitest";
import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { estimateMessageTokens } from "../context/token-estimator.js";
import { resolveModelContextBudget } from "../model/model-context-budget.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { createExecutionAgentCompactionController } from "../steps/execution-agent/compaction.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { listRetainedResultRanges, type RetainedResultRange } from "../steps/execution-agent/result-range-source.js";
import { projectRetainedResultOffer, projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { runExecutionAgentResponse } from "../steps/execution-agent/response-run.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { applyRunNote, projectRunNotes } from "../steps/execution-agent/run-notes.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { commitToolSearch } from "./support/execution-tool-search.js";
import { compactContinuation, readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

const manifestKind = "runtime_retained_result_ranges_v1";
const checkpointKind = "runtime_semantic_compaction_checkpoint_v2";
const lookupKind = "runtime_retained_result_lookup_v1";
const summaryKind = "runtime_retained_result_summaries_v1";
const receiptCount = 96;
const currentState = "All reports were collected.";
const nextStep = "Retrieve the exact diagnostic from report 001.";
const label = (n: number) => `Report ${String(n + 1).padStart(3, "0")}`;
const digest = (n: number) => `${label(n)} collected.`;
const diagnostic = (n: number) => `Report ${n}: unexpected delimiter at offset ${n + 17}.`;

async function compactedReports(contextWindowTokens: number, task = nextStep, separateWriter = false,
  { count = receiptCount, characters = 33_000, structuredFirst = false, findings = [] as string[] } = {}) {
  const snapshots: Record<string, unknown>[] = [];
  const f = await createControlsEvidenceFixture({
    onEvent(name, event) {
      if (name === "context.window.snapshot" && event?.phase === "pre_provider") snapshots.push(event);
    },
    prompt: task,
    modelPolicy: { providers: { openai: { type: "openai" } },
      profiles: { test: { provider: "openai", model: "test", contextWindowTokens,
        context: { tokenEstimation: { asciiCharactersPerToken: 4 } } },
        ...(separateWriter ? { writer: { provider: "openai", model: "writer", contextWindowTokens,
          context: { tokenEstimation: { asciiCharactersPerToken: 2 } } } } : {}) },
      defaults: { profileId: "test", ...(separateWriter ? { steps: { "execution.response": "writer" } } : {}) } },
  }, receiptCount * 2);
  f.countInputTokens.mockResolvedValue(undefined); // Use the configured deterministic estimator throughout admission.
  async function addReport(n: number, length = characters) {
    const call = activeEvidenceCall(f.ledger.current());
    const result = observeExternalResult({ status: "executed", effect: "read_only", completionActions: [],
      result: { tool: "arbitrary_plugin_tool", ok: true, actions: [{ type: "inspect_target", target: label(n) }],
        content: `${label(n)} received.`, stdout: "x".repeat(length), stderr: diagnostic(n), producedNewInformation: true } },
    "read_only").result;
    await f.commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
      intent: "Inspect the report.", controlsJson: JSON.stringify({ report: n }) });
    const executionId = f.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
    await f.commit({ authority: "runtime", type: "settle_capability_execution", callId: call.callId, executionId,
      outcome: result.outcome, summary: result.summary, exactResult: result.exactResult });
  }
  if (structuredFirst) await f.addResult(label(0));
  for (let n = structuredFirst ? 1 : 0; n < count; n++) await addReport(n);
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const store = f.request.contextCompactionStore!;
  const scopeId = `role:supervisor:${call.callId}:continuation`;
  function checkpointReports() {
    const current = f.ledger.current();
    const results = current.state.capabilityExecutions;
    const sources = results.map(execution => buildExecutionCapabilityResultSource(current, execution));
    store.registerSources(sources);
    store.commit({ kind: checkpointKind, scopeId,
      requestId: f.request.requestId, roleId: call.roleId, callId: call.callId, sourceRevision: current.revision,
      currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(f.request.prompt),
      contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
      sourceDigests: sources.map(({ sourceRef, sourceFingerprint }, n) => ({ sourceRef, sourceFingerprint, digest: digest(n) })),
      continuation: compactContinuation({ currentState, nextStep: task, findings }),
    });
    return new Set(results.map(row => row.executionId));
  }
  const compactedIds = checkpointReports();
  const options = { head, call, steeringSnapshot: f.steering.snapshot(), includeAcknowledgement: false, includeTitle: false, allowAuditor: false, allowPlanner: false };
  const budget = resolveModelContextBudget({ ...f.request, modelStep: "execution.decision" });
  return { ...f, ...options, options, budget, store, scopeId, snapshots, addReport, compactedIds, checkpointReports };
}

test("reading nine different notes is progress and a targeted search does not open the other reports", async () => {
  const f = await compactedReports(32_000, nextStep, false, { count: 11, characters: 20 });
  const checkpoint = f.store.get(f.scopeId)!;
  const offer = () => projectRunNotes(f.request, f.head, f.call.callId, f.budget)!;
  for (let n = 1; n <= 9; n++) {
    expect(offer().available).toBe(true);
    applyRunNote(f.request, f.head, f.call.callId, f.steeringSnapshot,
      { action: "run_notes", mode: "search", text: "#" + n + " collected" });
  }
  expect(offer().available).toBe(true);
  const content = offer().render(checkpoint).content;
  expect(JSON.parse(content).opened).toHaveLength(9);
  for (let i = 0; i < 9; i++) expect(content.split(digest(i))).toHaveLength(2);
  expect(content).not.toContain(digest(9));
});

type InventoryRow = Pick<RetainedResultRange, "resultRef"> & { executionId?: string; sourceId?: string; digest?: string };
type SearchMatch = { resultRef: string; field: string; line: number; text: string };

function lookups(wire: readonly ChatMessage[]) {
  return wire.flatMap(message => {
    const lookup = message.role === "user" && runtimeCapsule([message], lookupKind);
    return lookup ? [lookup] : [];
  });
}

function findSearchRef(lookups: Record<string, unknown>[], query: string) {
  const matches = lookups.filter(row => row.status === "searched")
    .flatMap(row => row.matches as SearchMatch[]);
  return matches.find(match => match.text.includes(query))?.resultRef;
}

const readDiagnostic = (resultRef: string) => ({
  action: "read_result_lines" as const, resultRef, field: "stderr" as const, startLine: 0, endLine: 0,
});

test.each([false, true])("five excerpts survive a new observation until the next compaction (steer=%s)", async steered => {
  const findings = ["All four reports concern the same incident."];
  const f = await compactedReports(32_000, nextStep, false, { count: 4, characters: 2_600, findings });
  let version = f.steeringSnapshot.version;
  const catalog = projectRetainedResultOffer(f.request, f.head, f.call, version, f.budget)!.message;
  const sources = runtimeCapsule([catalog], manifestKind)!.sources as InventoryRow[];
  const search = (query: string) => ({ action: "search_result_text" as const, query });
  const selections = [search(label(0)), readDiagnostic(sources[0]!.resultRef), readDiagnostic(sources[1]!.resultRef),
    search("unexpected delimiter"), search("received.")];
  for (const lookup of selections) selectRetainedResultView(f.request, f.call, version, lookup, f.head);
  if (steered) f.steering.append({ steerId: "format", text: "Give a brief explanation." });
  version = f.steering.snapshot().version;
  await f.addResult("Another observation.", { target: "additional" });
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const options = { ...f.options, head, call, steeringSnapshot: f.steering.snapshot() };
  const reply = { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const rows = lookups(messages as ChatMessage[]);
    expect(runtimeCapsule(messages, checkpointKind)?.historicalFindings).toEqual(findings);
    expect(JSON.stringify(messages).split(findings[0]!)).toHaveLength(2);
    expect(rows.map(row => row.selection)).toEqual(selections.map(({ action: _action, ...selection }) => selection));
    expect(rows.map(row => row.status)).toEqual(["searched", "read", "read", "searched", "searched"]);
    for (let n = 0; n < 4; n++) expect(JSON.stringify(rows)).toContain(diagnostic(n));
    expect(JSON.stringify(messages)).not.toContain("x".repeat(200));
    return reply;
  });
  await runExecutionAgentDecision(f.request, options);
  expect(projectLookupEvidence(f.request, head, call, version, "decision").latest).toBeUndefined();
  const response = projectLookupEvidence(f.request, head, call, version, "response");
  expect(response.latest !== undefined).toBe(!steered);
  expect(response.earlier).toHaveLength(steered ? 0 : 4);
  expect(projectLookupEvidence(f.request, head, call, version + 1, "decision").earlier).toEqual([]);
  const replaced = { ...head, state: { ...head.state, capabilityExecutions: head.state.capabilityExecutions.slice(1) } };
  expect(projectLookupEvidence(f.request, replaced, call, version, "decision").earlier).toEqual([]);

  // Newly compacted evidence needs room to work. Do not project the old selections into that candidate.
  for (let n = 4; n < 8; n++) await f.addReport(n, 30_000);
  const next = f.ledger.current();
  const nextCall = activeEvidenceCall(next);
  let compacted = false;
  f.invoke.mockImplementation(async ({ modelStep, messages }) => {
    if (modelStep === "context.compact") {
      compacted = true;
      return { text: JSON.stringify({ continuation: compactContinuation(),
        sourceDigests: semanticCompactionReplacementSlots(readCompactionEnvelope(messages as ChatMessage[]), () => "New evidence.") }), meta: {} };
    }
    expect(compacted).toBe(true);
    expect(lookups(messages as ChatMessage[])).toHaveLength(0);
    expect(JSON.stringify(messages)).not.toContain(findings[0]);
    expect(runtimeCapsule(messages, manifestKind)).toBeDefined();
    return reply;
  });
  await runExecutionAgentDecision(f.request, { ...options, head: next, call: nextCall });
  expect(projectLookupEvidence(f.request, next, nextCall, version, "decision").earlier).toEqual([]);
});

test("a new receipt joins repeated searches only after compaction, without stale misses or duplicate hits", async () => {
  const f = await compactedReports(32_000, nextStep, false, { count: 1, characters: 1_000 });
  const version = f.steeringSnapshot.version;
  const search = { action: "search_result_text" as const, query: "unexpected delimiter" };
  selectRetainedResultView(f.request, f.call, version, { ...search, query: label(1) }, f.head);
  selectRetainedResultView(f.request, f.call, version, search, f.head);
  await f.addReport(1, 70_000);
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const evidence = () => projectLookupEvidence(f.request, head, call, version, "decision");
  expect(evidence().earlier).toHaveLength(1);
  selectRetainedResultView(f.request, call, version, search, head);
  expect(evidence().earlier).toHaveLength(0);
  expect(runtimeCapsule([evidence().latest!], lookupKind)?.matches).toEqual([
    expect.objectContaining({ text: diagnostic(0) }),
  ]);
  f.checkpointReports();
  expect(evidence().latest).toBeUndefined();
  selectRetainedResultView(f.request, call, version, search, head);
  expect(evidence().earlier).toHaveLength(0);
  expect(runtimeCapsule([evidence().latest!], lookupKind)?.matches).toEqual([0, 1].map(n =>
    expect.objectContaining({ text: diagnostic(n) })));
  expect(projectRetainedResultOffer(f.request, head, call, version, f.budget)?.mayRead).toBe(true);
});

test("the same evidence window survives multiple steps until its sources change", async () => {
  const f = await compactedReports(32_000, nextStep, false, { count: 1, characters: 500 });
  const version = f.steeringSnapshot.version;
  const miss = { action: "search_result_text" as const, query: diagnostic(1) };
  const hit = { action: "search_result_text" as const, query: diagnostic(0) };
  const select = (query: typeof miss) => {
    const head = f.ledger.current();
    selectRetainedResultView(f.request, activeEvidenceCall(head), version, query, head);
  };
  const view = () => {
    const head = f.ledger.current();
    return projectLookupEvidence(f.request, head, activeEvidenceCall(head), version, "decision");
  };
  select(hit);
  select(miss);
  select(miss);
  expect(view().replay).toBeDefined();
  for (const term of ["source", "evidence"]) {
    await commitToolSearch(f.request, f.ledger, term);
    expect(view().replay).toBeUndefined();
    expect(view().latest).toBeUndefined();
    expect(lookups(view().earlier)).toMatchObject([
      { matches: [] }, { matches: [{ text: diagnostic(0) }] },
    ]);
  }
  // Even a large new result stays outside the retained catalog until the next checkpoint.
  await f.addReport(1, 70_000);
  const changed = f.ledger.current();
  expect(listRetainedResultRanges(changed, activeEvidenceCall(changed), f.compactedIds))
    .toMatchObject([{ executionId: changed.state.capabilityExecutions[0]!.executionId }]);
  expect(lookups(view().earlier)).toMatchObject([{ matches: [{ text: diagnostic(0) }] }]);
  select(miss);
  expect(runtimeCapsule([view().latest!], lookupKind)).toMatchObject({ matches: [] });
  const refreshed = f.checkpointReports();
  expect(listRetainedResultRanges(changed, activeEvidenceCall(changed), refreshed).map(row => row.executionId))
    .toEqual(changed.state.capabilityExecutions.map(row => row.executionId));
  expect(view().earlier).toEqual([]);
  select(hit);
  select(miss);
  expect(runtimeCapsule([view().latest!], lookupKind)).toMatchObject({ matches: [{ text: diagnostic(1) }] });
  // Replaying a stale head must not roll the live window back.
  selectRetainedResultView(f.request, f.call, version, hit, f.head);
  expect(view().latest!.content).toContain(diagnostic(1));
  expect(view().earlier).toHaveLength(1);
  f.steering.append({ steerId: "new-direction", text: "Focus on a different comparison." });
  // The previous version cannot be reused even by a caller holding both old parameters.
  expect(view()).toEqual({ latest: undefined, earlier: [], preferredRefs: [] });
});

test("only searchable results use pointers, retaining their original positions in a mixed checkpoint", async () => {
  const f = await compactedReports(32_000, nextStep, false, { count: 2, characters: 20, structuredFirst: true });
  const checkpoint = f.store.get(f.scopeId)!;
  const [structured, searchable] = checkpoint.sourceDigests;
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, checkpointKind)?.coveredSources).toEqual([
      structured, { ...searchable, digest: "#2" },
    ]);
    expect(runtimeCapsule(messages, "runtime_compacted_sources_v1")?.sources).toEqual([
      expect.objectContaining({ id: "#2" }),
    ]);
    const [row] = runtimeCapsule(messages, manifestKind)!.sources as InventoryRow[];
    expect(row!.sourceId).toBe("#2");
    return { text: JSON.stringify({ decision: readDiagnostic(row!.resultRef) }), meta: {} };
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "read", text: diagnostic(1) });
    expect(JSON.stringify(messages)).toContain(digest(0));
    return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  });
  await runExecutionAgentDecision(f.request, f.options);
  expect(f.store.get(f.scopeId)!.sourceDigests.map(row => row.digest)).toEqual([digest(0), digest(1)]);
});

test("the step budget still stops lookups without erasing already selected evidence", async () => {
  const f = await compactedReports(32_000, nextStep, false, { count: 2, characters: 500 });
  const head = { ...f.head, policy: { ...f.head.policy, limits: { ...f.head.policy.limits, maxCapabilityExecutions: 3 } } };
  const offer = () => projectRetainedResultOffer(f.request, head, f.call, 0, f.budget);
  const search = (query: string) => selectRetainedResultView(f.request, f.call, 0, { action: "search_result_text", query }, head);
  search(diagnostic(0));
  search(diagnostic(0));
  expect(offer()?.mayRead).toBe(true);
  search(diagnostic(1));
  expect(offer()?.mayRead).toBe(false);
  const writer = projectLookupEvidence(f.request, head, f.call, 0, "response");
  expect(writer.latest!.content).toContain(diagnostic(1));
  expect(writer.earlier[0]!.content).toContain(diagnostic(0));
  f.invoke.mockImplementationOnce(async ({ messages, format }) => {
    expect(JSON.stringify(format)).not.toContain("read_result_lines");
    expect(runtimeCapsule(messages, "runtime_compacted_sources_v1")?.sources).toEqual([]);
    expect(runtimeCapsule(messages, checkpointKind)?.coveredSources).toEqual(f.store.get(f.scopeId)!.sourceDigests);
    return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  });
  await runExecutionAgentDecision(f.request, { ...f.options, head });
});

test("tool discovery carries grouped hits as optional evidence, including after a second discovery", async () => {
  const findings = ["Both sources describe the same recording."];
  const f = await compactedReports(32_000, nextStep, false, { count: 2, characters: 500, findings });
  const query = [diagnostic(0), diagnostic(1)];
  selectRetainedResultView(f.request, f.call, 0, { action: "search_result_text", query }, f.head);
  const reply = { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  for (const term of ["source", "evidence"]) {
    const head = await commitToolSearch(f.request, f.ledger, term);
    const call = activeEvidenceCall(head);
    f.invoke.mockResolvedValueOnce(reply);
    await runExecutionAgentDecision(f.request, { ...f.options, head, call });
    const wire = f.invoke.mock.calls.at(-1)![0].messages as ChatMessage[];
    expect(JSON.stringify(wire).split(findings[0]!)).toHaveLength(2);
    const found = lookups(wire);
    expect(found).toMatchObject([{ selection: { query } }]);
    for (const text of query) expect(JSON.stringify(found[0]!.matches).split(text)).toHaveLength(2);
  }
  const head = f.ledger.current();
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: lookups(input.messages as ChatMessage[]).length ? 32_000 : 1_000,
    profileId: "test", provider: "openai", model: "test", contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  f.invoke.mockResolvedValueOnce(reply);
  await runExecutionAgentDecision(f.request, { ...f.options, head, call: activeEvidenceCall(head) });
  expect(lookups(f.invoke.mock.calls.at(-1)![0].messages as ChatMessage[])).toHaveLength(0);
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(Array(3).fill("execution.decision"));
  // A budget rejection belongs to the delivery attempt, not the retained evidence.
  f.countInputTokens.mockResolvedValue(undefined);
  f.invoke.mockResolvedValueOnce(reply);
  await runExecutionAgentDecision(f.request, { ...f.options, head, call: activeEvidenceCall(head) });
  expect(lookups(f.invoke.mock.calls.at(-1)![0].messages as ChatMessage[])).toMatchObject([{ selection: { query } }]);
  // A failed observation adds evidence without invalidating the previous facts or the successful lookup.
  await f.addResult("Unavailable.", { failed: true });
  const changed = await commitToolSearch(f.request, f.ledger, "apply");
  f.invoke.mockResolvedValueOnce(reply);
  await runExecutionAgentDecision(f.request, { ...f.options, head: changed, call: activeEvidenceCall(changed) });
  const afterFailure = f.invoke.mock.calls.at(-1)![0].messages as ChatMessage[];
  expect(runtimeCapsule(afterFailure, checkpointKind)?.historicalFindings).toEqual(findings);
  expect(lookups(afterFailure)).toMatchObject([{ selection: { query } }]);
});

test("the source index keeps all titles and every receipt searchable when the catalog overflows", async () => {
  const count = 20;
  const f = await compactedReports(32_000, nextStep, false, { count, characters: 2_600 });
  const digests = f.store.get(f.scopeId)!.sourceDigests.map(row => row.digest);
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const sources = runtimeCapsule(messages, manifestKind)!.sources as InventoryRow[];
    expect(sources.length).toBeLessThan(count);
    expect(sources[0]?.sourceId).toBe("#20");
    expect(sources.some(row => row.sourceId === "#1")).toBe(false);
    expect(sources.every(row => row.digest === undefined)).toBe(true);
    const index = runtimeCapsule(messages, "runtime_compacted_sources_v1")!;
    expect(index.sources).toEqual(digests.map((_, n) => ({ id: "#" + (n + 1), title: "Compacted " + label(n) })));
    expect(index.omittedOlderTitles).toBeUndefined();
    expect(runtimeCapsule(messages, checkpointKind)!.coveredSources).toEqual([]);
    expect(JSON.stringify(messages)).not.toContain(digests[0]);
    return reply({ action: "search_result_text", query: diagnostic(0) });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "searched", matches: [{ text: diagnostic(0) }] });
    return reply({ action: "respond" });
  });
  expect((await runExecutionAgentDecision(f.request, f.options)).decision.action).toBe("respond");
  const version = f.steeringSnapshot.version;
  const latest = () => projectLookupEvidence(f.request, f.head, f.call, version, "decision").latest!;
  const entries = listRetainedResultRanges(f.head, f.call, f.compactedIds);
  expect(entries).toHaveLength(count);
  for (const [n, entry] of entries.entries()) {
    selectRetainedResultView(f.request, f.call, version, { action: "search_result_text", query: label(n) }, f.head);
    const ref = findSearchRef(lookups([latest()]), label(n));
    expect(ref).toBe(entry.resultRef);
    selectRetainedResultView(f.request, f.call, version, readDiagnostic(ref!), f.head);
    expect(runtimeCapsule([latest()], lookupKind)).toMatchObject({ status: "read", text: diagnostic(n) });
  }
  expect(f.store.get(f.scopeId)!.sourceDigests.map(row => row.digest)).toEqual(digests);
  expect(f.ledger.current()).toBe(f.head);
});

test("the bounded 8K offer allows discovery of the oldest omitted receipt by its literal text", async () => {
  const f = await compactedReports(8192);
  const entries = listRetainedResultRanges(f.head, f.call, f.compactedIds);
  const lookup = () => projectLookupEvidence(f.request, f.head, f.call, f.steeringSnapshot.version, "decision");
  const offer = () => projectRetainedResultOffer(f.request, f.head, f.call, f.steeringSnapshot.version, f.budget)!;
  expect(entries).toHaveLength(receiptCount);
  const available = assessRequestMessagesBudget({ messages: [], budget: f.budget }).budget.availableInputTokens;
  const initial = offer();
  expect(estimateMessageTokens(initial.message, f.budget.tokenEstimation)).toBeLessThanOrEqual(Math.floor(available / 8));
  const inventory = runtimeCapsule([initial.message], manifestKind)!;
  const rows = inventory.sources as InventoryRow[];
  expect(rows).not.toContainEqual(expect.objectContaining({ resultRef: entries[0]!.resultRef }));
  expect(inventory.omittedSourceCount).toBe(receiptCount - rows.length);
  expect(inventory.olderCursor).toBeUndefined();
  selectRetainedResultView(f.request, f.call, f.steeringSnapshot.version, { action: "search_result_text", query: label(0) }, f.head);
  const search = runtimeCapsule([lookup().latest!], lookupKind)!;
  expect(search.matches).toContainEqual(expect.objectContaining({ resultRef: entries[0]!.resultRef, field: "content", line: 0 }));
  const selectedRef = findSearchRef([search], label(0))!;
  const promoted = runtimeCapsule([offer().message], manifestKind)!.sources as InventoryRow[];
  expect(promoted[0]!.resultRef).toBe(selectedRef);
  selectRetainedResultView(f.request, f.call, f.steeringSnapshot.version, readDiagnostic(selectedRef), f.head);
  expect(runtimeCapsule([lookup().latest!], lookupKind)).toMatchObject({
    status: "read", text: diagnostic(0), executionId: entries[0]!.executionId,
  });
  expect(f.ledger.current()).toBe(f.head);
}, 30_000);

const trials = [
  { window: 8192, separateWriter: false, exact: true },
  { window: 16384, separateWriter: false, exact: true },
  { window: 8192, separateWriter: true, exact: true },
  { window: 8192, separateWriter: false, exact: false },
  { window: 8192, separateWriter: true, exact: false },
];

for (const { window, separateWriter, exact } of trials) {
  const mode = exact ? "exact diagnostics" : "checkpoint summaries";
  const writer = separateWriter ? "separately budgeted writer" : "shared profile";
  test(`the EA can find and answer with two ${mode} among 96 results at ${window} tokens, ${writer}`, async context => {
    const requested = [receiptCount - 1, exact ? 0 : 77];
    const task = `Quote the ${mode} for ${requested.map(label).join(" and ")}.`;
    const f = await compactedReports(window, task, separateWriter);
    const entries = listRetainedResultRanges(f.head, f.call, f.compactedIds);
    const original = f.store.get(f.scopeId)!;
    expect(original.sourceDigests).toHaveLength(receiptCount);
    const input = buildExecutionAgentInput(f.request, f.options);
    const controller = createExecutionAgentCompactionController(f.request, {
      ...f.options, consumer: "execution.decision", allowedConsumers: ["execution.decision", "execution.response"],
    });
    const canonical = controller.project(input.messages);
    const withoutOffer = canonical.filter(message => message.role !== "user" || !runtimeCapsule([message], manifestKind));
    const allReceipts = assessRequestMessagesBudget({
      messages: [...withoutOffer, { role: "user", content: JSON.stringify({ sources: entries }) }],
      format: input.format, budget: f.budget,
    });
    if (window === 8192) expect(allReceipts.fits).toBe(false);

    const requestedRefs = requested.map(n => entries[n]!.resultRef);
    const expected = requested.map(exact ? diagnostic : digest);
    const decisions: number[] = [];
    let summaryCount = 0;
    let responseInput = 0;
    const readRefs: string[] = [];
    const searches: string[] = [];
    const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
    f.invoke.mockImplementation(async request => {
      const response = request.modelStep === "execution.response";
      expect(["execution.decision", "execution.response"]).toContain(request.modelStep);
      const wire = request.messages as ChatMessage[];
      const budget = resolveModelContextBudget({ ...f.request, modelStep: response ? "execution.response" : "execution.decision" });
      const assessment = assessRequestMessagesBudget({ messages: wire, format: request.format as ModelGatewayJsonSchemaFormat, budget });
      expect(assessment.fits, JSON.stringify(assessment.budget)).toBe(true);
      expect(f.snapshots.at(-1)).toMatchObject({
        modelStep: request.modelStep, admissionOutcome: "accepted", measurement: "estimated",
        estimatedInputTokens: assessment.budget.estimatedInputTokens, availableInputTokens: assessment.budget.availableInputTokens,
      });
      expect(runtimeCapsule(wire, checkpointKind)?.continuation).toMatchObject({ currentState, nextStep: task });
      const findings = lookups(wire);
      const exactReads = findings.filter(row => row.status === "read" && row.field === "stderr");
      const inventory = runtimeCapsule(wire, response ? summaryKind : manifestKind)!;
      const rows = inventory.sources as InventoryRow[];

      if (response) {
        responseInput = assessment.budget.estimatedInputTokens;
        expect(runtimeCapsule(wire, manifestKind)).toBeUndefined();
        expect(inventory.action).toBeUndefined();
        summaryCount = rows.length;
        expect(new Set(rows.map(row => row.executionId)).size).toBe(summaryCount);
        expect(inventory.omittedSummaryCount ?? 0).toBe(receiptCount - summaryCount);
        if (separateWriter) expect(summaryCount).toBeLessThan(receiptCount);
        // The author renders evidence from its own complete wire. The test's expected strings are compared outside.
        const requestedLabels = wire.find(message => message.role === "user" && message.content.startsWith("Quote the "))!
          .content.match(/Report \d{3}/g)!;
        const answer = requestedLabels.flatMap(query => {
          const summary = rows.find(row => row.digest?.startsWith(query));
          if (!exact) return summary?.digest ?? [];
          const selected = exactReads.find(row => row.resultRef === summary?.resultRef);
          return typeof selected?.text === "string" ? selected.text : [];
        });
        return { text: answer.join("\n") || "No supporting evidence.", meta: {} };
      }

      decisions.push(assessment.budget.estimatedInputTokens);
      const index = runtimeCapsule(wire, "runtime_compacted_sources_v1")!;
      const titles = index.sources as { id: string; title: string }[];
      expect(titles.length + Number(index.omittedOlderTitles)).toBe(receiptCount);
      expect(JSON.stringify(wire)).not.toContain(digest(requested[0]!));
      expect(assessment.budget.formatReserveTokens).toBeGreaterThan(0);
      expect(decisions.length).toBeLessThanOrEqual(4);
      if (decisions.length === 1) {
        expect(rows.some(row => row.resultRef === requestedRefs[0])).toBe(true);
        expect(rows.some(row => row.resultRef === requestedRefs[1])).toBe(false);
        expect(findings).toEqual([]);
      }
      for (const n of requested) {
        const query = label(n);
        const title = titles.find(row => row.title === "Compacted " + query);
        const ref = rows.find(row => title && row.sourceId === title.id)?.resultRef ?? findSearchRef(findings, query);
        if (!ref) {
          expect(searches).not.toContain(query);
          searches.push(query);
          return reply({ action: "search_result_text", query });
        }
        if (exact && !exactReads.some(row => row.resultRef === ref)) {
          expect(readRefs).not.toContain(ref);
          readRefs.push(ref);
          return reply(readDiagnostic(ref));
        }
      }
      // This decision must see both findings concurrently. Remembering the script's previous response would mask the Luna loop.
      if (exact) expect(exactReads.map(row => row.text)).toEqual(expect.arrayContaining(expected));
      else expect(rows.map(row => row.resultRef)).toEqual(expect.arrayContaining(requestedRefs));
      return reply({ action: "respond" });
    });

    expect((await runExecutionAgentDecision(f.request, f.options)).decision.action).toBe("respond");
    expect(await runExecutionAgentResponse(f.request, f.options)).toBe(expected.join("\n"));
    expect(readRefs).toEqual(exact ? requestedRefs : []);
    expect(searches).toEqual([label(requested[1]!)]);
    expect(f.ledger.current()).toBe(f.head);
    expect(f.head.state.capabilityExecutions).toHaveLength(receiptCount);
    expect(f.store.get(f.scopeId)).toBe(original);
    expect(f.snapshots.filter(row => row.modelStep === "execution.response")).toHaveLength(1);
    await context.annotate(`Decisions ${decisions.length}, searches ${searches.length}, reads ${readRefs.length}, peak decision input ${Math.max(...decisions)}, ` +
      `author input ${responseInput}, summaries ${summaryCount}/${receiptCount}.`);
  }, 30_000);
}

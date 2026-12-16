import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { compactContinuation, readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";
import { createRetainedResultFixture } from "./support/retained-result-fixture.js";
import { runExecutionAgentResponse } from "../steps/execution-agent/response-run.js";
import { buildExecutionAgentResponseInput } from "../steps/execution-agent/response-input.js";
import { buildExecutionCapabilityResultSource, createExecutionResultSourceInputProjection } from "../steps/execution-agent/capability-result-context.js";
import { resolveExecutionResultBudget } from "../steps/execution-agent/capability-result-budget.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { applyRunNote, projectRunNotes } from "../steps/execution-agent/run-notes.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { resultRefFor } from "../steps/execution-agent/result-range-source.js";
import { runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";

const diagnostic = "diagnosis at the end of the retained stream";
const manifestKind = "runtime_retained_result_ranges_v1";
const lookupKind = "runtime_retained_result_lookup_v1";

async function settledFixture(clipped: boolean) {
  const f = await createRetainedResultFixture({ ok: false, error: "failed", content: "Receipt.",
    stdout: clipped ? "row of saved text\n".repeat(2_500) : "x", stderr: diagnostic });
  const options = { head: f.head, call: f.call, steeringSnapshot: f.steering.snapshot(),
    allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false };
  return { f, options };
}

test("a direct line selection reaches the next decision and the response without another execution", async () => {
  const { f, options } = await settledFixture(true);
  const before = buildExecutionAgentInput(f.request, options);
  const manifest = runtimeCapsule(before.messages, manifestKind);
  const [source] = manifest?.sources as { resultRef: string }[];
  expect(before.contract.allowResultRange).toBe(true);
  expect(JSON.stringify(before.messages)).not.toContain(diagnostic);
  const select = { action: "read_result_lines", resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 0 };
  f.invoke.mockImplementationOnce(async () => ({ text: JSON.stringify({ decision: select }), meta: {} }));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "read", text: diagnostic, startLine: 0, endLine: 0 });
    return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const lookup = runtimeCapsule(messages, lookupKind);
    expect(lookup).toMatchObject({ text: diagnostic, field: "stderr" });
    expect(runtimeCapsule(messages, manifestKind)).toBeUndefined();
    return { text: String(lookup!.text), meta: {} };
  });
  expect(await runExecutionAgentResponse(f.request, options)).toBe(diagnostic);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(1);
  expect(f.ledger.current().revision).toBe(options.head.revision);
  const newSteering = { ...options, steeringSnapshot: { version: 1, updates: [] } };
  expect(runtimeCapsule(buildExecutionAgentResponseInput(f.request, newSteering).messages, lookupKind)).toBeUndefined();
});

test("a field omitted in full remains distinguishable from an empty stream in the compactor input", async () => {
  const { f, options } = await settledFixture(true);
  const source = buildExecutionCapabilityResultSource(f.head, f.head.state.capabilityExecutions[0]!);
  const project = createExecutionResultSourceInputProjection(f.head, options.call.callId, resolveExecutionResultBudget(f.request));
  const view = JSON.parse(JSON.parse(project(source).content).content).result;
  expect(view.adapterResult.result.stderr).toBe("");
  expect(view.presentation.clippedFields).toContainEqual({ field: "stderr", shown: 0, total: diagnostic.length });
  expect(JSON.parse(JSON.parse(source.content).content).result.adapterResult.result.stderr).toBe(diagnostic);
});

test("ordinary tool evidence carries neither a saved range offer nor selected findings", async () => {
  const { f, options } = await settledFixture(false);
  const input = buildExecutionAgentInput(f.request, options);
  expect(input.contract.allowResultRange).toBeUndefined();
  expect(runtimeCapsule(input.messages, manifestKind)).toBeUndefined();
  expect(runtimeCapsule(input.messages, lookupKind)).toBeUndefined();
  expect(JSON.stringify(input.messages)).toContain(diagnostic);
});

test.each(["search_result_text", "read_result_lines", "grouped search"])("the first decision after in-flight compaction can immediately use %s", async action => {
  const { f, options } = await settledFixture(false);
  expect(buildExecutionAgentInput(f.request, options).contract.allowResultRange).toBeUndefined();
  f.countInputTokens.mockImplementation(async input => ({
    inputTokens: input.modelStep === "execution.decision" && JSON.stringify(input.messages).includes(diagnostic) &&
      !runtimeCapsule(input.messages, lookupKind) ? 32_000 : 1_000,
    profileId: "test", provider: "openai", model: "test", contextWindowTokens: 32_000, source: "provider_input_token_count",
  }));
  let decisions = 0;
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "context.compact") {
      const envelope = readCompactionEnvelope(input.messages as ChatMessage[]);
      return { text: JSON.stringify({ continuation: compactContinuation(),
        sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Report inspected.") }), meta: {} };
    }
    expect(input.modelStep).toBe("execution.decision");
    const lookup = runtimeCapsule(input.messages, lookupKind);
    let decision: object;
    if (++decisions === 1) {
      expect(lookup).toBeUndefined();
      expect(JSON.stringify(input.messages)).not.toContain(diagnostic);
      expect(JSON.stringify(input.messages)).not.toContain("Report inspected.");
      const catalog = runtimeCapsule(input.messages, manifestKind);
      expect(catalog?.sources).toEqual([{ sourceId: "#1",
        resultRef: resultRefFor(f.request.requestId, f.head.state.capabilityExecutions[0]!), channels: expect.arrayContaining([
        { field: "stderr", shown: 0, total: diagnostic.length, lineCount: 1 },
      ]) }]);
      expect(JSON.stringify(input.format)).toContain("search_result_text");
      expect(JSON.stringify(input.format)).toContain("read_result_lines");
      const wire = JSON.stringify({ messages: input.messages, format: input.format });
      expect(wire).not.toContain("run_notes");
      expect(wire).not.toContain("lookup_results");
      expect(runtimeCapsule(input.messages, "runtime_compacted_sources_v1")?.sources)
        .toEqual([{ id: "#1", title: "Compacted evidence.read" }]);
      const counted = f.countInputTokens.mock.calls.filter(([call]) => call.modelStep === input.modelStep).at(-1)![0];
      expect(counted.format).toEqual(input.format);
      expect(counted.messages).toEqual(input.messages);
      const [source] = catalog!.sources as { resultRef: string }[];
      const lines = { resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 0 };
      decision = action === "read_result_lines" ? { action, ...lines }
        : { action: "search_result_text", query: action === "grouped search" ? ["diagnosis", "missing", "stream"] : "diagnosis" };
    } else {
      if (action === "grouped search") expect(lookup).toMatchObject({
        selection: { query: ["diagnosis", "missing", "stream"] }, status: "searched",
        outputCoverage: ["complete", "none", "complete"], matches: [{ lines: [{ text: diagnostic, queryIndexes: [0, 2] }] }],
      });
      else expect(lookup).toMatchObject(action === "search_result_text"
        ? { status: "searched", matches: [{ text: diagnostic }] } : { status: "read", text: diagnostic });
      decision = { action: "respond" };
    }
    return { text: JSON.stringify({ decision }), meta: {} };
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke.mock.calls.map(([call]) => call.modelStep)).toEqual(["context.compact", "execution.decision", "execution.decision"]);
  const activity = vi.mocked(f.request.onEvent).mock.calls
    .filter(([name]) => name === "runtime.state")
    .map(([, state]) => state?.reason);
  expect(activity).toEqual([undefined, "reviewing_earlier_results"]);
  if (action === "grouped search") {
    f.invoke.mockImplementationOnce(async ({ modelStep, messages }) => {
      expect(modelStep).toBe("execution.response");
      expect(runtimeCapsule(messages, lookupKind)).toMatchObject({
        selection: { query: ["diagnosis", "missing", "stream"] },
        matches: [{ field: "stderr", lines: [{ text: diagnostic, queryIndexes: [0, 2] }] }],
      });
      return { text: diagnostic, meta: {} };
    });
    expect(await runExecutionAgentResponse(f.request, options)).toBe(diagnostic);
  }
  expect(f.ledger.current()).toBe(f.head);
});

function saveDigest(f: Awaited<ReturnType<typeof createRetainedResultFixture>>, requestId = f.request.requestId, digest = "Report inspected.") {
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

test("the EA receives only the compacted source index, with note actions absent and canonical lookup intact", async () => {
  const { f, options } = await settledFixture(false);
  const checkpoint = saveDigest(f, f.request.requestId, "Private finding. Recovered detail")!;
  const input = buildExecutionAgentInput(f.request, options);
  expect(input.contract.allowRunNotes).toBeUndefined();
  expect(input.contract.allowResultRange).toBe(true);
  for (const mode of ["save", "search"]) {
    const text = JSON.stringify({ decision: { action: "run_notes", mode, text: "#1" } });
    expect(parseExecutionAgentDecisionOutput(text, input.contract).ok).toBe(false);
  }
  f.invoke.mockImplementationOnce(async ({ messages, format }) => {
    expect(runtimeCapsule(messages, "runtime_compacted_sources_v1")).toEqual({
      kind: "runtime_compacted_sources_v1", authority: "reference_only",
      sources: [{ id: "#1", title: "Compacted evidence.read" }],
    });
    const wire = JSON.stringify({ messages, format });
    expect(wire).not.toContain("run_notes");
    expect(wire).not.toContain("Private finding.");
    expect(wire).not.toContain("Recovered detail");
    expect(wire).toContain(checkpoint.sourceDigests[0]!.sourceRef);
    expect(wire).toContain("search_result_text");
    expect(wire).toContain("read_result_lines");
    return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(f.ledger.current()).toBe(f.head);
});

test("only the requested excerpts remain open across decisions, coalescing overlaps until the next compaction", async () => {
  const { f, options } = await settledFixture(false);
  const digest = "🙂".repeat(180) + "shared fact" + "x".repeat(2400) + "late detail";
  const original = saveDigest(f, f.request.requestId, digest)!;
  const search = (text: string) => applyRunNote(f.request, f.head, f.call.callId, options.steeringSnapshot,
    { action: "run_notes", mode: "search", text });
  const view = (head = f.head) => projectRunNotes(f.request, head, f.call.callId)!;
  const visible = (head = f.head) => JSON.parse(view(head).render(original).content);
  search("unmatched term");
  search("another term");
  expect(view().available).toBe(true);
  search("#1");
  expect(visible().opened).toEqual([{ id: "#1", start: 0, end: 240, total: Array.from(digest).length,
    text: Array.from(digest).slice(0, 240).join("") }]);
  search("#1 shared fact");
  expect(visible().opened).toMatchObject([{ start: 0, end: 340 }]);
  search("#1 @340");
  expect(visible().opened).toMatchObject([{ start: 0, end: 580 }]);
  expect(JSON.stringify(visible())).not.toContain("late detail");
  search("late detail");
  expect(visible().opened).toHaveLength(2);
  search(original.sourceDigests[0]!.sourceRef);
  expect(visible().reply.noNewText).toBe(true);
  expect(view().available).toBe(true);
  search("#1 shared fact");
  expect(view().available).toBe(false);
  const later = { ...f.head, revision: f.head.revision + 1 };
  expect(view(later).available).toBe(true);
  const wire = JSON.stringify(visible(later));
  expect(wire.split("shared fact")).toHaveLength(2);
  expect(wire.split("late detail")).toHaveLength(2);
  expect(wire).not.toContain("x".repeat(600));
  const next = saveDigest(f, f.request.requestId, "Changed note")!;
  expect(JSON.parse(view().render(next).content).opened).toBeUndefined();
  search("#1");
  expect(JSON.parse(view().render(next).content).opened).toMatchObject([{ id: "#1", text: "Changed note" }]);
});

test("a small result replaced by a digest can be searched and read without repeating the tool", async () => {
  const { f, options } = await settledFixture(false);
  expect(buildExecutionAgentInput(f.request, options).contract.allowResultRange).toBeUndefined();
  const checkpoint = saveDigest(f)!;
  const input = buildExecutionAgentInput(f.request, options);
  expect(input.contract.allowResultRange).toBe(true);
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const catalog = runtimeCapsule(messages, manifestKind);
    expect(catalog?.sources).toEqual([{ sourceId: "#1",
      resultRef: resultRefFor(f.request.requestId, f.head.state.capabilityExecutions[0]!), channels: expect.arrayContaining([
      { field: "stderr", shown: 0, total: diagnostic.length, lineCount: 1 },
    ]) }]);
    expect(JSON.stringify(messages)).toContain("Report inspected.");
    expect(JSON.stringify(messages)).not.toContain(diagnostic);
    return reply({ action: "search_result_text", query: "diagnosis" });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const lookup = runtimeCapsule(messages, lookupKind);
    expect(lookup).toMatchObject({ status: "searched", matches: [{ field: "stderr", line: 0, text: diagnostic }] });
    const [match] = lookup!.matches as { resultRef: string; field: string; line: number }[];
    return reply({ action: "read_result_lines", resultRef: match!.resultRef, field: match!.field,
      startLine: match!.line, endLine: match!.line });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "read", text: diagnostic, truncated: false });
    return reply({ action: "respond" });
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(f.ledger.current()).toBe(f.head);
  expect(f.request.contextCompactionStore!.get(checkpoint.scopeId)).toEqual(checkpoint);
});

test("another request's checkpoint cannot grant access even to an identical receipt", async () => {
  const { f, options } = await settledFixture(false);
  saveDigest(f, "another-request");
  expect(buildExecutionAgentInput(f.request, options).contract.allowResultRange).toBeUndefined();
  const version = options.steeringSnapshot.version;
  selectRetainedResultView(f.request, f.call, version, { action: "search_result_text", query: "diagnosis" }, f.head);
  const lookup = projectLookupEvidence(f.request, f.head, f.call, version, "decision");
  expect(JSON.parse(lookup.latest!.content)).toMatchObject({ status: "searched", matches: [], sources: [] });
});

test("a digest cannot enable lookup of a different receipt with the same execution ID", async () => {
  const { f, options } = await settledFixture(false);
  const other = await createRetainedResultFixture({ content: "A different receipt." });
  expect(other.executionId).toBe(f.executionId);
  saveDigest(other);
  const request = { ...f.request, contextCompactionStore: other.request.contextCompactionStore! };
  expect(buildExecutionAgentInput(request, options).contract.allowResultRange).toBeUndefined();
});

test("failed lookups leave prior successful findings available within the active ledger", async () => {
  const { f, options } = await settledFixture(true);
  const [source] = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!.sources as { resultRef: string }[];
  const version = options.steeringSnapshot.version;
  function select(line: number) {
    selectRetainedResultView(f.request, f.call, version, { action: "read_result_lines",
      resultRef: source!.resultRef, field: "stdout", startLine: line, endLine: line }, f.head);
  }
  select(0);
  select(1);
  select(1);
  select(999_999);
  const lookup = (consumer: "decision" | "response") => projectLookupEvidence(f.request, f.head, f.call, version, consumer);
  expect(JSON.parse(lookup("decision").latest!.content).status).toBe("invalid_range");
  const writer = lookup("response");
  expect(JSON.parse(writer.latest!.content)).toMatchObject({ status: "read", startLine: 1 });
  expect(writer.earlier.map(message => JSON.parse(message.content).startLine)).toEqual([0]);
  expect(writer.preferredRefs).toEqual([source!.resultRef]);
  const missing = { ...f.head, state: { ...f.head.state, capabilityExecutions: [] } };
  for (const evidence of [
    projectLookupEvidence(f.request, missing, f.call, version, "response"),
    projectLookupEvidence(f.request, f.head, { ...f.call, activationCount: f.call.activationCount + 1 }, version, "response"),
    projectLookupEvidence(f.request, f.head, f.call, version + 1, "response"),
  ]) expect(evidence).toEqual({ latest: undefined, earlier: [], preferredRefs: [] });
});

test("different requests returning the same saved lines show only the latest reply to both consumers", async () => {
  const { f, options } = await settledFixture(true);
  const catalog = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!;
  const [{ resultRef }] = catalog.sources as [{ resultRef: string }];
  const version = options.steeringSnapshot.version;
  const read = (endLine: number) => selectRetainedResultView(f.request, f.call, version,
    { action: "read_result_lines", resultRef, field: "stdout", startLine: 0, endLine }, f.head);
  read(2499);
  const first = JSON.parse(projectLookupEvidence(f.request, f.head, f.call, version, "decision").latest!.content);
  expect(first.truncated).toBe(true);
  read(first.endLine);
  for (const consumer of ["decision", "response"] as const) {
    const view = projectLookupEvidence(f.request, f.head, f.call, version, consumer);
    expect(JSON.parse(view.latest!.content)).toMatchObject({ text: first.text, truncated: false,
      selection: { endLine: first.endLine } });
    expect(view.earlier).toEqual([]);
  }
  read(2499);
  const again = projectLookupEvidence(f.request, f.head, f.call, version, "decision");
  expect(JSON.parse(again.latest!.content)).toEqual(first);
  expect(again.earlier).toEqual([]);
});

test("overlapping reads preserve both uncovered ends, line endings and independent fields", async () => {
  const lines = ["same\r\n", "same\r\n", "\r\n", "🙂\n", "tail\n"];
  const f = await createRetainedResultFixture({ stdout: lines.join("") + "padding\n".repeat(8000), stderr: lines.join("") });
  const options = { head: f.head, call: f.call, steeringSnapshot: f.steering.snapshot(),
    allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false };
  const catalog = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!;
  const [{ resultRef }] = catalog.sources as [{ resultRef: string }];
  const version = options.steeringSnapshot.version;
  const read = (field: "stdout" | "stderr", startLine: number, endLine: number) =>
    selectRetainedResultView(f.request, f.call, version, { action: "read_result_lines", resultRef, field, startLine, endLine }, f.head);
  read("stderr", 0, 4);
  read("stdout", 0, 4);
  read("stdout", 1, 2);
  for (const consumer of ["decision", "response"] as const) {
    const view = projectLookupEvidence(f.request, f.head, f.call, version, consumer);
    expect(JSON.parse(view.latest!.content)).toMatchObject({ startLine: 1, endLine: 2, text: "same\r\n\r\n" });
    expect(view.earlier.map(row => JSON.parse(row.content))).toMatchObject([
      { field: "stdout", startLine: 0, endLine: 0, text: "same\r\n", truncated: true },
      { field: "stdout", startLine: 3, endLine: 4, text: "🙂\ntail\n", truncated: true },
      { field: "stderr", startLine: 0, endLine: 4, text: lines.join("") },
    ]);
  }
  read("stdout", 0, 4);
  const again = projectLookupEvidence(f.request, f.head, f.call, version, "decision");
  expect(JSON.parse(again.latest!.content).text).toBe(lines.join(""));
  expect(again.earlier).toHaveLength(1);
  expect(JSON.parse(again.earlier[0]!.content).field).toBe("stderr");
});

test("bounds the number of successful selections while retaining the newest line", async () => {
  const { f, options } = await settledFixture(true);
  const [source] = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!.sources as { resultRef: string }[];
  for (let line = 0; line < 100; line++) {
    selectRetainedResultView(f.request, f.call, options.steeringSnapshot.version, {
      action: "read_result_lines", resultRef: source!.resultRef, field: "stdout", startLine: line, endLine: line,
    }, f.head);
  }
  const findings = projectLookupEvidence(f.request, f.head, f.call, options.steeringSnapshot.version, "response");
  expect(findings.earlier).toHaveLength(95);
  expect(JSON.parse(findings.earlier.at(-1)!.content).startLine).toBe(4);
  expect(JSON.parse(findings.latest!.content).startLine).toBe(99);
});

test("a repeated miss keeps the inventory and other selections usable", async () => {
  const { f, options } = await settledFixture(true);
  const select = { action: "read_result_lines", resultRef: "expired-result", field: "stderr", startLine: 0, endLine: 0 };
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  f.invoke.mockResolvedValueOnce(reply(select));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(messages)).not.toContain(diagnostic);
    return reply(select);
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, manifestKind)).toBeDefined();
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "unavailable", alreadyDelivered: true });
    return reply({ action: "search_result_text", query: diagnostic });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "searched" });
    expect(JSON.stringify(messages)).toContain(diagnostic);
    return reply({ action: "respond" });
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(4);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(1);
});

test("a clipped selection points to its first unread line and a replay cannot close the source", async () => {
  const { f, options } = await settledFixture(true);
  const [{ resultRef }] = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!.sources as [{ resultRef: string }];
  const read = { action: "read_result_lines", resultRef, field: "stdout", startLine: 91, endLine: 2499 };
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  let next = 0;
  f.invoke.mockResolvedValueOnce(reply(read));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const first = runtimeCapsule(messages, lookupKind)!;
    next = Number(first.endLine) + 1;
    expect(first).toMatchObject({ truncated: true, nextStartLine: next });
    return reply(read);
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, manifestKind)).toBeDefined();
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ nextStartLine: next, alreadyDelivered: true });
    expect((messages as ChatMessage[]).filter(m => m.role === "user" && runtimeCapsule([m], lookupKind))).toHaveLength(1);
    return reply({ ...read, startLine: next, endLine: next });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const latest = runtimeCapsule(messages, lookupKind)!;
    expect(latest).toMatchObject({ startLine: next, endLine: next, truncated: false });
    expect(latest.nextStartLine).toBeUndefined();
    expect(latest.alreadyDelivered).toBeUndefined();
    return reply({ action: "respond" });
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(4);
  expect(f.ledger.current().revision).toBe(options.head.revision);
});

test("only a consecutive replay is guarded, and it never becomes writer feedback", async () => {
  const { f, options } = await settledFixture(false);
  saveDigest(f);
  const select = { action: "search_result_text" as const, query: ["diagnosis", "stream"] };
  const version = options.steeringSnapshot.version;
  const ask = () => selectRetainedResultView(f.request, f.call, version, select, f.head);
  ask();
  ask();
  const input = buildExecutionAgentInput(f.request, options);
  const parse = (decision: object) => parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), input.contract);
  expect(parse(select)).toMatchObject({ ok: false, issues: [{ code: "execution_result_lookup_repeated" }] });
  expect(parse({ ...select, query: "different" }).ok).toBe(true);
  expect(parse({ action: "read_result_lines", resultRef: "new", field: "stdout", startLine: 0, endLine: 0 }).ok).toBe(true);
  const writer = projectLookupEvidence(f.request, f.head, f.call, version, "response");
  expect(JSON.parse(writer.latest!.content)).not.toHaveProperty("alreadyDelivered");
  expect(writer.earlier).toHaveLength(0);
  saveDigest(f, f.request.requestId, "Second checkpoint.");
  const fresh = buildExecutionAgentInput(f.request, options);
  expect(runtimeCapsule(fresh.messages, lookupKind)).toBeUndefined();
  expect(fresh.contract.replayedResultSelection).toBeUndefined();
  expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision: select }), fresh.contract).ok).toBe(true);
  ask();
  const found = projectLookupEvidence(f.request, f.head, f.call, version, "decision");
  expect(found.latest!.content).toContain(diagnostic);
});

test("a partial line never suggests skipping its missing tail", async () => {
  const f = await createRetainedResultFixture({ stdout: "🙂".repeat(30_000) + "\r\nsecond\n" });
  const resultRef = resultRefFor(f.request.requestId, f.head.state.capabilityExecutions[0]!);
  const version = f.steering.snapshot().version;
  selectRetainedResultView(f.request, f.call, version, {
    action: "read_result_lines", resultRef, field: "stdout", startLine: 0, endLine: 1,
  }, f.head);
  const view = projectLookupEvidence(f.request, f.head, f.call, version, "decision");
  const result = JSON.parse(view.latest!.content);
  expect(result).toMatchObject({ startLine: 0, endLine: 0, truncated: true, partialLine: 0 });
  expect(result.nextStartLine).toBeUndefined();
  expect(result.text.endsWith("🙂")).toBe(true);
});

test("persistent repetition uses bounded repair with both lookup choices still offered", async () => {
  const { f, options } = await settledFixture(true);
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  const same = reply({ action: "search_result_text", query: diagnostic });
  f.invoke.mockResolvedValueOnce(same).mockResolvedValueOnce(same).mockResolvedValueOnce(same);
  f.invoke.mockImplementationOnce(async ({ messages, format }) => {
    expect(JSON.stringify(messages)).toContain("execution_result_lookup_repeated");
    expect(JSON.stringify(format)).toContain("search_result_text");
    expect(JSON.stringify(format)).toContain("read_result_lines");
    const resultRef = resultRefFor(f.request.requestId, f.head.state.capabilityExecutions[0]!);
    return reply({ action: "read_result_lines", resultRef, field: "stdout", startLine: 0, endLine: 0 });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(JSON.stringify(messages)).toContain(diagnostic);
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "read", startLine: 0, endLine: 0 });
    return reply({ action: "respond" });
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(5);
  expect(f.ledger.current()).toBe(f.head);
});

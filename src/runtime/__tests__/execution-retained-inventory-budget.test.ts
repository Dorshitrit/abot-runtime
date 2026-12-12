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
import { projectExecutionResultBudget } from "../steps/execution-agent/capability-result-budget.js";
import { listRetainedResultRanges, type RetainedResultRange } from "../steps/execution-agent/result-range-source.js";
import { projectRetainedResultOffer, projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { runExecutionAgentResponse } from "../steps/execution-agent/response-run.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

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

async function compactedReports(contextWindowTokens: number, task = nextStep, separateWriter = false) {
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
  const prefix = "x".repeat(33_000);
  for (let n = 0; n < receiptCount; n++) {
    const call = activeEvidenceCall(f.ledger.current());
    const result = observeExternalResult({ status: "executed", effect: "read_only", completionActions: [],
      result: { tool: "arbitrary_plugin_tool", ok: true, output: `${label(n)} received.`, stdout: prefix, stderr: diagnostic(n), producedNewInformation: true } },
    "read_only", true).result;
    await f.commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
      intent: "Inspect the report.", controlsJson: JSON.stringify({ report: n }) });
    const executionId = f.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
    await f.commit({ authority: "runtime", type: "settle_capability_execution", callId: call.callId, executionId,
      outcome: result.outcome, observedEffect: result.observedEffect, summary: result.summary, exactResult: result.exactResult });
  }
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const sources = head.state.capabilityExecutions.map(execution => buildExecutionCapabilityResultSource(head, execution));
  const store = f.request.contextCompactionStore!;
  store.registerSources(sources);
  const scopeId = `role:supervisor:${call.callId}:continuation`;
  store.commit({ kind: checkpointKind, scopeId,
    requestId: f.request.requestId, roleId: call.roleId, callId: call.callId, sourceRevision: head.revision,
    currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(f.request.prompt),
    contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }, n) => ({ sourceRef, sourceFingerprint, digest: digest(n) })),
    continuation: compactContinuation({ currentState, nextStep: task }),
  });
  const options = { head, call, steeringSnapshot: f.steering.snapshot(), includeAcknowledgement: false, includeTitle: false, allowAuditor: false, allowPlanner: false };
  const budget = resolveModelContextBudget({ ...f.request, modelStep: "execution.decision" });
  return { ...f, ...options, options, budget, store, scopeId, snapshots };
}

type InventoryRow = RetainedResultRange & { digest?: string };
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

test("the bounded 8K offer allows discovery of the oldest omitted receipt by its literal text", async () => {
  const f = await compactedReports(8192);
  const entries = listRetainedResultRanges(f.head, f.call, projectExecutionResultBudget(f.budget));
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
  expect(search.matches).toContainEqual(expect.objectContaining({ resultRef: entries[0]!.resultRef, field: "output", line: 0 }));
  const selectedRef = findSearchRef([search], label(0))!;
  const promoted = runtimeCapsule([offer().message], manifestKind)!.sources as InventoryRow[];
  expect(promoted[0]!.resultRef).toBe(selectedRef);
  selectRetainedResultView(f.request, f.call, f.steeringSnapshot.version, readDiagnostic(selectedRef), f.head);
  expect(runtimeCapsule([lookup().latest!], lookupKind)).toMatchObject({
    status: "read", text: diagnostic(0), executionId: entries[0]!.executionId,
  });
  expect(f.ledger.current()).toBe(f.head);
});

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
    const entries = listRetainedResultRanges(f.head, f.call, projectExecutionResultBudget(f.budget));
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
      expect(assessment.budget.formatReserveTokens).toBeGreaterThan(0);
      expect(decisions.length).toBeLessThanOrEqual(4);
      if (decisions.length === 1) {
        expect(rows.some(row => row.resultRef === requestedRefs[0])).toBe(true);
        expect(rows.some(row => row.resultRef === requestedRefs[1])).toBe(false);
        expect(findings).toEqual([]);
      }
      for (const n of requested) {
        const query = label(n);
        const ref = rows.find(row => row.digest?.startsWith(query))?.resultRef ?? findSearchRef(findings, query);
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
      else expect(rows.map(row => row.digest)).toEqual(expect.arrayContaining(expected));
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

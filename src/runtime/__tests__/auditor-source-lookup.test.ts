import { afterEach, beforeEach, expect, test } from "vitest";
import { projectAnthropicFormat, projectOllamaFormat, projectOpenAIResponsesFormat } from "../../model-gateway/structured-output/projection.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { createAuditorDecisionFormat } from "../steps/auditor-decision/format.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { resolveModelContextBudget } from "../model/model-context-budget.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  bindAuditorEvidence,
  encodeExecutionAgentAuditObjective,
  parseAuditorDecisionOutput,
  projectAuditorAssignment,
  projectAuditorWorkEvidence,
} from "../steps/auditor-decision/index.js";
import { projectAuditorEvidenceRepresentation } from "../steps/auditor-decision/evidence-representation.js";
import { createAuditorSourceLookup } from "../steps/auditor-decision/source-lookup.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { MAX_SELECTED_RESULT_LOOKUPS } from "../steps/execution-agent/result-range-contract.js";
import { resultRefFor, type RetainedLookupResult } from "../steps/execution-agent/result-range-source.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const observedLine = "  shared-key observed 42 💡  \r\n";
const inputLine = "shared-key requested 17\n";

async function fixture(compacted = true, inputLength = 900) {
  const { request, ledger, commit, invoke } = await createControlsEvidenceFixture();
  for (const [command, stdout] of [
    ["x".repeat(inputLength) + "\n" + inputLine, "first\r\n" + observedLine + "last"],
    ["shared-key outside input", "shared-key outside output"],
  ]) {
    const call = activeEvidenceCall(ledger.current());
    const controlsJson = JSON.stringify({ command });
    const started = await commit({
      authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "evidence.read", intent: "Inspect a record.",
      controlsJson, actionFingerprint: hash(controlsJson),
    });
    await commit({
      authority: "runtime", type: "settle_capability_execution", callId: call.callId,
      executionId: started.state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded",
      summary: "Record inspected.",
      exactResult: {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: { tool: "example", ok: true, content: "Read succeeded.", stdout },
      },
    });
  }
  const before = ledger.current();
  const caller = activeEvidenceCall(before);
  const [selected, sibling] = before.state.capabilityExecutions;
  if (compacted) {
    const sources = before.state.capabilityExecutions.map(row => buildExecutionCapabilityResultSource(before, row));
    const store = request.contextCompactionStore!;
    store.registerSources(sources);
    store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: `role:supervisor:${caller.callId}:continuation`,
      requestId: request.requestId, roleId: caller.roleId, callId: caller.callId, sourceRevision: before.revision,
      currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(request.prompt),
      contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
      sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({
        sourceRef, sourceFingerprint, digest: "An observation was recorded.",
      })),
      continuation: compactContinuation(),
    });
  }
  const head = await commit({
    authority: "active_role", type: "open_child", callerCallId: caller.callId, roleId: "reviewer",
    objective: encodeExecutionAgentAuditObjective(["request_completion"]),
  });
  const audit = projectAuditorAssignment(request, head, activeEvidenceCall(head));
  const evidence = projectAuditorWorkEvidence(head, caller.callId);
  const assignment = bindAuditorEvidence(audit, evidence, [selected.executionId]);
  const budget = resolveModelContextBudget({ ...request, modelStep: "auditor.decision" });
  const lookup = createAuditorSourceLookup(head, assignment, budget);
  if (!lookup) throw new Error("Selected source lookup missing");
  const search = { action: "search_result_text", auditId: audit.auditId, query: ["shared-key"] };
  const read = (resultRef: string, field = "stdout") => ({
    action: "read_result_lines", auditId: audit.auditId, resultRef, field, startLine: 1, endLine: 1,
  });
  return { head, ledger, request, invoke, audit, assignment, budget, selected, sibling, lookup, search, read };
}

function collect(lookup: NonNullable<ReturnType<typeof createAuditorSourceLookup>>, record: Record<string, unknown>) {
  const choice = lookup.parse(record);
  if (!choice.ok) throw new Error(JSON.stringify(choice.issues));
  const remaining = lookup.offer.remainingLookups;
  const reply = JSON.parse(lookup.collect(choice.decision).content);
  expect(lookup.offer.remainingLookups).toBe(remaining - 1);
  expect(reply).toMatchObject({
    kind: "runtime_auditor_lookup_v1", authority: "passive_reference_only", auditId: record.auditId,
  });
  return reply.result as RetainedLookupResult;
}

test("lookup actions are strictly scoped to the review and keep provider schemas enforceable", async () => {
  const { assignment, search, read, request, selected } = await fixture();
  const format = createAuditorDecisionFormat(assignment, true);
  for (const decision of [search, read(resultRefFor(request.requestId, selected))]) {
    expect(validateJsonSchemaValue(format, { decision })).toBeUndefined();
    expect(validateJsonSchemaValue(format, { decision: { ...decision, auditId: "wrong" } })).toBeDefined();
    expect(validateJsonSchemaValue(createAuditorDecisionFormat(assignment), { decision })).toBeDefined();
  }
  const anthropic = projectAnthropicFormat(format);
  if (anthropic.transport !== "tool") throw new Error("Expected structured audit output");
  expect(anthropic.enforcement.strict).toBe(true);
  for (const schema of [anthropic.schema, projectOpenAIResponsesFormat(format).format, projectOllamaFormat(format).format]) {
    expect(JSON.stringify(schema)).toContain("read_result_lines");
    expect(JSON.stringify(schema)).toContain("search_result_text");
  }
});

test("Auditor can search and read the original output behind a verified EA summary", async () => {
  const { head, ledger, request, invoke, assignment, selected, lookup, search, read } = await fixture();
  const digest = assignment.compactedSourceEvidence?.sources.find(row => row.executionId === selected.executionId);
  const visible = projectAuditorEvidenceRepresentation(assignment.evidence[0]!, digest);
  expect(visible.compactedSourceEvidence?.digest).toBe("An observation was recorded.");
  expect(visible).not.toHaveProperty("adapterResult");
  expect(JSON.stringify(lookup.offer)).not.toContain("shared-key");

  const ref = resultRefFor(request.requestId, selected);
  const result = collect(lookup, search);
  expect(result).toMatchObject({
    status: "searched", matches: expect.arrayContaining([
      expect.objectContaining({ resultRef: ref, field: "stdout", lines: [expect.objectContaining({ line: 1 })] }),
    ]),
  });
  expect(collect(lookup, read(visible.compactedSourceEvidence!.sourceRef))).toMatchObject({
    status: "read", field: "stdout", resultRef: ref, text: observedLine, truncated: false,
  });
  // Both the older search and the newer read are still visible.
  expect(lookup.parse(search).ok).toBe(false);
  expect(lookup.parse(read(ref)).ok).toBe(false);
  expect(ledger.current()).toBe(head);
  expect(invoke).not.toHaveBeenCalled();
});

test.each([false, true])("action input stays distinct from the same literal in output (compacted=%s)", async compacted => {
  const { lookup, search, read, request, selected } = await fixture(compacted, compacted ? 11_000 : 900);
  const result = collect(lookup, search);
  if (result.status !== "searched") throw new Error("Search did not run");
  const control = result.matches.find(match => match.resultRef.startsWith("control-"));
  if (!control) throw new Error("Accepted action input missing");
  expect(control.resultRef).not.toBe(resultRefFor(request.requestId, selected));
  expect(lookup.offer.sources).toContainEqual(expect.objectContaining({
    resultRef: control.resultRef, input: "command", executionId: selected.executionId,
  }));
  expect(collect(lookup, read(control.resultRef, control.field))).toMatchObject({
    status: "read", resultRef: control.resultRef, text: inputLine, truncated: false,
  });
});

test("a shared keyword and a known reference grant no access outside the selected request and evidence", async () => {
  const { lookup, search, read, request, selected, sibling, assignment } = await fixture();
  const siblingDigest = assignment.compactedSourceEvidence!.sources.find(row => row.executionId === sibling.executionId)!;
  expect(JSON.stringify(lookup.offer)).not.toContain(sibling.executionId);
  expect(JSON.stringify(collect(lookup, search))).not.toContain("outside");
  for (const ref of [siblingDigest.sourceRef, resultRefFor(request.requestId, sibling), resultRefFor("another-request", selected)]) {
    expect(collect(lookup, read(ref))).toMatchObject({ status: "unavailable" });
  }
});

test("only selected evidence from the same ledger revision can open a reader", async () => {
  const { head, audit, assignment, budget, sibling } = await fixture();
  expect(createAuditorSourceLookup(head, audit, budget)).toBeUndefined();
  expect(createAuditorSourceLookup(head, { ...assignment, selectedEvidenceIds: [sibling.executionId] }, budget)).toBeUndefined();
  expect(createAuditorSourceLookup(head, { ...assignment, sourceRevision: head.revision - 1 }, budget)).toBeUndefined();
  const substituted = { ...assignment.evidence[0]!, adapterResult: sibling.exactResult! };
  expect(createAuditorSourceLookup(head, { ...assignment, evidence: [substituted] }, budget)).toBeUndefined();
});

test("lookups cannot settle an audit, change the evidence bundle or spend the same selection twice", async () => {
  const { lookup, search, assignment, sibling } = await fixture();
  const verdict = {
    auditId: assignment.auditId, verdict: "pass", criterionIds: assignment.criterionIds, gaps: [],
    neededEvidenceIds: assignment.selectedEvidenceIds, notNeededEvidenceIds: [sibling.executionId],
    requestedEvidenceIds: [],
  };
  const parseVerdict = (decision: object) => parseAuditorDecisionOutput(JSON.stringify({ decision }), assignment);
  expect(parseVerdict(search).ok).toBe(false);
  expect(lookup.parse({ ...search, auditId: "another-audit" }).ok).toBe(false);
  collect(lookup, search);
  expect(lookup.parse(search).ok).toBe(false);
  expect(lookup.offer.remainingLookups).toBe(MAX_SELECTED_RESULT_LOOKUPS - 1);
  expect(lookup.parse(verdict).ok).toBe(false);
  expect(parseVerdict({ ...verdict, neededEvidenceIds: [sibling.executionId],
    notNeededEvidenceIds: assignment.selectedEvidenceIds }).ok).toBe(false);
  expect(parseVerdict(verdict)).toMatchObject({ ok: true, decision: verdict });
});

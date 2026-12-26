import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { MAX_SELECTED_RESULT_LOOKUPS } from "../steps/execution-agent/result-range-contract.js";
import type { RetainedLookupResult } from "../steps/execution-agent/result-range-source.js";
import {
  AUDIT_CRITERION_IDS,
  AUDIT_RUNNER_FINAL,
  auditMessages,
  auditRootPrelude,
  createAuditorRunnerFixture,
  readAuditCapsule,
  type AuditRunnerInput,
} from "./support/auditor-runner-fixture.js";
import { readExecutionChildResultEvidence } from "./support/execution-child-result-evidence.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

const LOOKUP = "runtime_auditor_lookup_v1";
const QUERY = "record-";

function latestLookup(input: AuditRunnerInput, auditId: string) {
  const messages = auditMessages(input).filter(message => message.role === "user").reverse();
  const receipt = readAuditCapsule<{ result: RetainedLookupResult }>({ ...input, messages }, LOOKUP);
  expect(receipt).toMatchObject({ authority: "passive_reference_only", auditId });
  return receipt;
}

// Keep exact paths in the selected action inputs only, never in the tool's report.
function omitPathReferences(fixture: ReturnType<typeof createAuditorRunnerFixture>) {
  fixture.execute.mockImplementation(async ({ controls }) => {
    const record = fixture.records.find(item => item.path === controls.path)!;
    return {
      outcome: "succeeded", summary: record.exactResult.payload.summary,
      exactResult: { ...record.exactResult, references: [] },
    };
  });
}

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

test.each([0, 1])("Auditor can search and read only selected action %i before compaction", async selected => {
  let rootDecisions = 0;
  let reviews = 0;
  let auditId = "";
  let resultRef = "";
  const fixture = createAuditorRunnerFixture(input => {
    const chosen = fixture.records[selected]!;
    const other = fixture.records[1 - selected]!;
    if (input.modelStep === "execution.decision") {
      rootDecisions += 1;
      if (rootDecisions <= 3) return auditRootPrelude(rootDecisions, 2);
      expect(reviews).toBe(3);
      const receipts = readExecutionChildResultEvidence(input);
      expect(receipts).toHaveLength(1);
      expect(JSON.parse(receipts[0]!.summary)).toMatchObject({
        auditId, verdict: "pass", evidenceBinding: { selectedEvidenceIds: [chosen.executionId] },
      });
      return { action: "respond" };
    }

    expect(input.modelStep).toBe("auditor.decision");
    const assignment = readAuditCapsule<{ phase: string; auditId: string }>(
      input, "runtime_execution_agent_auditor_assignment_v1",
    );
    if (assignment.phase === "selection") {
      expect(auditId).toBe("");
      auditId = assignment.auditId;
      return { auditId, selectedEvidenceIds: [chosen.executionId] };
    }
    expect(assignment).toMatchObject({ phase: "review", auditId });
    const proof = readAuditCapsule<{ evidence: { executionId: string; adapterResult: unknown }[] }>(
      input, "runtime_execution_agent_auditor_evidence_v1",
    );
    expect(proof.evidence).toMatchObject([{ executionId: chosen.executionId, adapterResult: expect.any(Object) }]);
    expect(JSON.stringify(proof.evidence[0]!.adapterResult)).not.toContain(chosen.path);
    expect(JSON.stringify(input.messages)).not.toContain(other.path);
    reviews += 1;
    // Both paths contain the literal. Neither tool output includes its input.
    if (reviews === 1) {
      expect(JSON.stringify(input.messages)).not.toContain(chosen.path);
      return { action: "search_result_text", auditId, query: QUERY };
    }
    const receipt = latestLookup(input, auditId);
    if (reviews === 2) {
      expect(receipt.result).toMatchObject({
        status: "searched",
        matches: [{ resultRef: expect.stringMatching(/^control-/), field: "content", line: 0, text: chosen.path }],
      });
      if (receipt.result.status !== "searched") throw new Error("Expected an audit search receipt");
      resultRef = receipt.result.matches[0]!.resultRef;
      return { action: "read_result_lines", auditId, resultRef, field: "content", startLine: 0, endLine: 0 };
    }
    expect(reviews).toBe(3);
    expect(receipt.result).toMatchObject({
      status: "read", resultRef, field: "content", text: chosen.path, truncated: false,
    });
    return {
      auditId, verdict: "pass", criterionIds: AUDIT_CRITERION_IDS, gaps: [],
      neededEvidenceIds: [chosen.executionId], notNeededEvidenceIds: [other.executionId], requestedEvidenceIds: [],
    };
  }, 2);

  omitPathReferences(fixture);
  const result = await runRequestRunner(fixture.request);
  expect(result).toMatchObject({ output: AUDIT_RUNNER_FINAL });
  expect(fixture.execute).toHaveBeenCalledTimes(2);
  expect(rootDecisions).toBe(4);
  expect(resultRef).toMatch(/^control-/);
  for (const [input] of fixture.invoke.mock.calls) {
    if (input.modelStep === "auditor.decision") continue;
    expect(JSON.stringify(input.messages)).not.toContain(LOOKUP);
    expect(JSON.stringify(input.messages)).not.toContain("runtime_auditor_sources_v1");
    expect(JSON.stringify(input.messages)).not.toContain(resultRef);
  }
});

test("the last lookup still identifies both original actions when only verdicts remain", async () => {
  let root = 0;
  let reviews = 0;
  const fixture = createAuditorRunnerFixture(input => {
    if (input.modelStep === "execution.decision") {
      return ++root <= 3 ? auditRootPrelude(root, 2) : { action: "respond" };
    }
    const { phase, auditId } = readAuditCapsule<{ phase: string; auditId: string }>(
      input, "runtime_execution_agent_auditor_assignment_v1",
    );
    const ids = fixture.records.map(row => row.executionId);
    if (phase === "selection") return { auditId, selectedEvidenceIds: ids };
    if (++reviews <= MAX_SELECTED_RESULT_LOOKUPS) {
      return { action: "search_result_text", auditId, query: [QUERY, "term-" + reviews] };
    }
    expect(JSON.stringify(input.format)).not.toContain("search_result_text");
    expect(JSON.stringify(input.messages)).not.toContain("runtime_auditor_sources_v1");
    expect(JSON.stringify(input.messages)).not.toContain("remainingLookups");
    const { result } = latestLookup(input, auditId);
    expect(result).toMatchObject({ status: "searched", matches: expect.arrayContaining(
      fixture.records.map(row => expect.objectContaining({
        source: "path", executionId: row.executionId, lines: [expect.objectContaining({ text: row.path })],
      })),
    ) });
    return {
      auditId, verdict: "pass", criterionIds: AUDIT_CRITERION_IDS, gaps: [],
      neededEvidenceIds: ids, notNeededEvidenceIds: [], requestedEvidenceIds: [],
    };
  }, 2);
  await expect(runRequestRunner(fixture.request)).resolves.toMatchObject({ output: AUDIT_RUNNER_FINAL });
  expect(reviews).toBe(MAX_SELECTED_RESULT_LOOKUPS + 1);
  expect(fixture.execute).toHaveBeenCalledTimes(2);
});

test.each([false, true])("Auditor can reread an evicted action without refunding lookups (eviction=%s)", async evict => {
  let root = 0;
  let reads = 0;
  const fixture = createAuditorRunnerFixture(input => {
    if (input.modelStep === "execution.decision") {
      return ++root <= 3 ? auditRootPrelude(root, 2) : { action: "respond" };
    }
    const { phase, auditId } = readAuditCapsule<{ phase: string; auditId: string }>(
      input, "runtime_execution_agent_auditor_assignment_v1",
    );
    const ids = fixture.records.map(row => row.executionId);
    if (phase === "selection") return { auditId, selectedEvidenceIds: ids };
    const { lookup } = readAuditCapsule<{
      lookup?: { remainingLookups: number; sources: { input?: string; resultRef: string }[] };
    }>(input, "runtime_execution_agent_auditor_evidence_v1");
    const visible = JSON.stringify(input.messages);
    for (const [index, record] of fixture.records.entries()) {
      const shown = evict ? reads > 0 && (reads - 1) % 2 === index : reads > index;
      expect(visible.includes(record.path), `visibility of ${record.path} after ${reads} reads`).toBe(shown);
    }
    if (reads) {
      const previous = fixture.records[(reads - 1) % 2]!;
      expect(latestLookup(input, auditId).result).toMatchObject({
        status: "read", text: previous.path, executionId: previous.executionId,
      });
    }
    if (reads < MAX_SELECTED_RESULT_LOOKUPS) {
      expect(lookup?.remainingLookups).toBe(MAX_SELECTED_RESULT_LOOKUPS - reads);
      const paths = lookup!.sources.filter(source => source.input === "path");
      if (reads < 2 || evict) {
        const { resultRef } = paths[reads % 2]!;
        reads += 1;
        return { action: "read_result_lines", auditId, resultRef, field: "content", startLine: 0, endLine: 0 };
      }
    } else {
      expect(lookup).toBeUndefined();
      expect(JSON.stringify(input.format)).not.toContain("read_result_lines");
    }
    return {
      auditId, verdict: "pass", criterionIds: AUDIT_CRITERION_IDS, gaps: [],
      neededEvidenceIds: ids, notNeededEvidenceIds: [], requestedEvidenceIds: [],
    };
  }, 2);
  omitPathReferences(fixture);
  const request = deriveTestRequestExecutionScope(fixture.request, {
    modelGatewayClient: {
      ...fixture.request.modelGatewayClient,
      async countInputTokens(input) {
        if (input.modelStep !== "auditor.decision") return;
        const excerpts = auditMessages(input).filter(row => row.content.includes(LOOKUP));
        return {
          inputTokens: evict && excerpts.length > 1 ? 128_000 : 8_000,
          profileId: "audit-test", provider: "ollama", model: "audit-test", contextWindowTokens: 128_000,
          source: "provider_input_token_count",
        };
      },
    },
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: AUDIT_RUNNER_FINAL });
  expect(reads).toBe(evict ? MAX_SELECTED_RESULT_LOOKUPS : 2);
  expect(fixture.execute).toHaveBeenCalledTimes(2);
  expect(fixture.invoke.mock.calls.filter(([input]) => input.modelStep === "auditor.decision")).toHaveLength(reads + 2);
});

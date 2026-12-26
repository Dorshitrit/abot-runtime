import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import {
  AUDIT_CRITERION_IDS, AUDIT_RUNNER_FINAL, auditMessages, auditRootPrelude,
  createAuditorRunnerFixture, readAuditCapsule, type AuditRunnerInput,
} from "./support/auditor-runner-fixture.js";
import { readExecutionChildResultEvidence } from "./support/execution-child-result-evidence.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

type Case = "another entry" | "selected original" | "missing";
const target = "route-7f21.txt";

function offered(input: AuditRunnerInput, decision: object) {
  if (typeof input.format !== "object" || input.format?.type !== "json_schema")
    throw new Error("Missing auditor schema");
  return !validateJsonSchemaValue(input.format, { decision });
}

async function review(scenario: Case) {
  let root = 0;
  let reviews = 0;
  const repairs: string[] = [];
  const verdicts: string[] = [];
  const fixture = createAuditorRunnerFixture(input => {
    if (input.modelStep === "execution.decision") {
      root++;
      if (root === 2) return {
        action: "invoke_capabilities",
        workingDirectory: ".",
        invocations: fixture.records.map(({ path }) => ({
          capabilityId: "fixture.observe", selectionControls: { path },
        })),
      };
      if (root <= 3) return auditRootPrelude(root, 2);
      const receipt = readExecutionChildResultEvidence(input).at(-1)!;
      expect(receipt.outcome).toBe("completed");
      const { verdict } = JSON.parse(receipt.summary);
      verdicts.push(verdict);
      return verdict === "needs_evidence" ? auditRootPrelude(3, 2) : { action: "respond" };
    }

    const { auditId, phase } = readAuditCapsule<{ auditId: string; phase: string }>(
      input, "runtime_execution_agent_auditor_assignment_v1",
    );
    const { inventory } = readAuditCapsule<{ inventory: { executionId: string }[] }>(
      input, "runtime_execution_agent_auditor_inventory_v1",
    );
    const ids = inventory.map(row => row.executionId);
    if (phase === "selection") {
      return { auditId, selectedEvidenceIds: scenario === "another entry" ? ids.slice(0, 1) : ids };
    }
    const { selectedEvidenceIds } = readAuditCapsule<{ selectedEvidenceIds: string[] }>(
      input, "runtime_execution_agent_auditor_evidence_v1",
    );
    const common = { auditId, criterionIds: AUDIT_CRITERION_IDS, neededEvidenceIds: ids, notNeededEvidenceIds: [] };
    const gaps = [{ criterionId: AUDIT_CRITERION_IDS[0], description: "The route input is unverified." }];
    const request = { ...common, verdict: "needs_evidence", gaps, requestedEvidenceIds: selectedEvidenceIds };
    const gap = { ...common, verdict: "gaps", gaps, requestedEvidenceIds: [] };
    const search = { auditId, action: "search_result_text", query: "route-" };
    const repair = auditMessages(input).find(m => m.role === "system" && m.content.includes("Repair attempt:"));
    const lookup = auditMessages(input).some(m => m.content.includes("runtime_auditor_lookup_v1"));
    reviews++;
    if (lookup) {
      const { result } = readAuditCapsule<{ result: { status: string; matches: { text: string }[] } }>(
        input, "runtime_auditor_lookup_v1",
      );
      expect(result.status).toBe("searched");
      expect(result.matches.map(match => match.text)).toEqual(scenario === "missing" ? [] : [target]);
      return result.matches.some(match => match.text.startsWith("route-"))
        ? { ...common, verdict: "pass", gaps: [], requestedEvidenceIds: [] } : gap;
    }
    expect(JSON.stringify(input.messages)).not.toContain(target);
    expect(offered(input, search)).toBe(true);
    if (selectedEvidenceIds.length === ids.length) expect(offered(input, gap)).toBe(true);
    // Reproduce one rejected request for the current bundle before taking a legal alternative.
    if (reviews === 1) return request;
    if (repair) {
      expect(repair.content).toContain("auditor_evidence_bundle_already_reviewed");
      repairs.push(repair.content);
    }
    if (selectedEvidenceIds.length < ids.length) {
      const expanded = { ...request, requestedEvidenceIds: ids };
      expect(offered(input, expanded)).toBe(true);
      return expanded;
    }
    return search;
  }, 2);

  // Keep the input paths only in the original action, separate from its outcome.
  if (scenario !== "missing") fixture.records[1]!.path = target;
  fixture.execute.mockImplementation(async ({ controls }) => {
    const row = fixture.records.find(record => controls.path === record.path)!;
    return {
      outcome: "succeeded", summary: row.exactResult.payload.summary,
      exactResult: { ...row.exactResult, references: [] },
    };
  });
  const request = deriveTestRequestExecutionScope(fixture.request, {
    prompt: "Inspect two records. Audit whether one input filename starts with route-.",
  });
  await expect(runRequestRunner(request)).resolves.toMatchObject({ output: AUDIT_RUNNER_FINAL });
  expect(fixture.execute).toHaveBeenCalledTimes(2);
  expect(repairs).toHaveLength(1);
  return { verdicts, reviews, repair: repairs[0]! };
}

test("a repair can request a new bundle containing both needed records", async () => {
  expect(await review("another entry")).toMatchObject({ verdicts: ["needs_evidence", "pass"], reviews: 4 });
});

test.each(["selected original", "missing"] as const)(
  "a repair can inspect the selected originals and settle the actual gap (%s)",
  async scenario => {
    expect(await review(scenario)).toMatchObject({
      verdicts: [scenario === "missing" ? "gaps" : "pass"], reviews: 3,
    });
  },
);

test("repair does not exclusively demand a new bundle when all available records are needed and selected", async () => {
  const { repair } = await review("selected original");
  // A neutral rejection is fine. If the repair recommends another bundle, it must allow a feasible alternative.
  const demandsBundle = /\bbundle\b/i.test(repair) && /\brequest\b/i.test(repair);
  const allowsAlternative = /search_result_text|read_result_lines|lookup|verdict|\bgaps\b/i.test(repair);
  expect(demandsBundle && !allowsAlternative, repair).toBe(false);
});

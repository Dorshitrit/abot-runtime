import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestExecutionScope } from "../request/execution-scope.js";
import { createReviewerDecisionFormat } from "../steps/reviewer-decision/format.js";
import { estimateReferenceDataTokens, projectReviewerFinalEvidence } from "../steps/reviewer-decision/final-evidence.js";
import { projectReviewerReviewSnapshot } from "../steps/reviewer-decision/projection.js";
import { GENERIC_REVIEWER_EXECUTOR } from "../steps/reviewer-decision/run.js";
import { createDependencyCheckpoints } from "./support/super-dependency-compaction-fixture.js";
import {
  commitDependencyCommand, dependencyObservationFixture, UNSELECTED_SOURCE,
} from "./support/super-dependency-observation-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";

beforeEach(() => configureDebugLogger({enabled: false}));
afterEach(resetDebugLoggerConfig);

const rawSummary = "OWNER_ORIGINAL_DETAILED_OBSERVATION";
const rawTail = "ORIGINAL_SUMMARY_CONTINUATION";
const freshBody = "NEW_VERIFICATION_AFTER_CHECKPOINT";

const freshSummary = "Fresh verification summary";

async function reviewFixture(inheritedCheckpoint: boolean, fresh = { summary: freshSummary, body: freshBody }) {
  const f = await dependencyObservationFixture({
    first: { summary: rawSummary + " old detail".repeat(250) + rawTail },
  });
  const { store } = createDependencyCheckpoints(f);
  if (inheritedCheckpoint) {
    const inherited = createDependencyCheckpoints(f, { consumerOwned: true });
    for (const checkpoint of inherited.checkpoints) {
      store.commit({
        ...checkpoint,
        sourceDigests: checkpoint.sourceDigests.map(digest => ({
          ...digest, digest: "INHERITED_COPY_" + digest.sourceRef,
        })),
      });
    }
  }
  // A follow-up Worker observes the target after inheriting the earlier Worker's evidence.
  await commitDependencyCommand(f.ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: f.call.callId, invocationAttempt: f.call.activationCount, capabilityId: "verify",
    declaredEffect: "observation", intent: "Verify the latest result.", controlsJson: "{}" });
  const freshId = f.ledger.current().state.capabilityExecutions.at(-1)!.executionId;
  await commitDependencyCommand(f.ledger, { authority: "runtime", type: "settle_capability_execution",
    callId: f.call.callId, executionId: freshId, outcome: "succeeded", observedEffect: "observation",
    summary: fresh.summary, referenceData: fresh.body,
    exactResult: { kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed",
      ok: true, payload: { detail: fresh.body } } });
  await commitDependencyCommand(f.ledger, { authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: f.call.callId, outcome: "completed", summary: "The new verification finished." });
  const followUp = f.ledger.current().state.results.at(-1)!;
  await commitDependencyCommand(f.ledger, { authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "reviewer", objective: f.prompt,
    dependencyResultRefs: [f.firstResult.resultRef, f.selectedResult.resultRef, followUp.resultRef] });
  const reviewer = f.ledger.current().state.calls.at(-1)!;
  const gateway = semanticContractFixture({contextWindowTokens: 32_768});
  const request = deriveTestRequestExecutionScope(gateway.params.request as RequestExecutionScope, {
    requestId: f.requestId, prompt: f.prompt, contextCompactionStore: store,
    runnerConfig: { ...gateway.params.request.runnerConfig, steps: {
      ...gateway.params.request.runnerConfig.steps, "reviewer.decision": { timeoutMs: 5_000 },
    } },
  });
  return { ...f, freshId, reviewer, gateway, request };
}

function occurrences(text: string, marker: string) {
  return text.split(marker).length - 1;
}

test.each([
  { inheritedCheckpoint: false, sharesSummary: false },
  { inheritedCheckpoint: true, sharesSummary: false },
  { inheritedCheckpoint: true, sharesSummary: true },
])("Reviewer sends covered and fresh bodies once ($inheritedCheckpoint, shared fresh summary: $sharesSummary)",
  async ({ inheritedCheckpoint, sharesSummary }) => {
    const f = await reviewFixture(inheritedCheckpoint, { summary: sharesSummary ? freshBody : freshSummary, body: freshBody });
    f.gateway.countInputTokens.mockImplementation(async () => ({
      inputTokens: 2_000, profileId: "contract-model", provider: "openai", model: "contract-test",
      contextWindowTokens: 32_768, source: "provider_input_token_count",
    }));
    f.gateway.invoke.mockImplementation(async input => {
      expect(input.modelStep).toBe("reviewer.decision");
      const messages = input.messages as readonly ChatMessage[];
      expect(f.gateway.countInputTokens.mock.calls.at(-1)![0].messages).toEqual(messages);
      const audit = JSON.parse(messages.at(-1)!.content) as {
        auditScope: {reviewScopeId: string}; effects: Array<{evidenceRef: string}>;
      };
      const visible = messages.map(message => message.content).join("\n");
      const ids = audit.effects.map(effect => effect.evidenceRef);
      expect([...ids].sort()).toEqual([f.firstExecutionId, f.nestedExecutionId, f.freshId].sort());

      // The same evidence ID is referenced in the audit and appendix. Count its body separately.
      expect(occurrences(visible, f.firstExecutionId)).toBeGreaterThan(1);
      if (!sharesSummary) expect(occurrences(visible, freshSummary)).toBe(1);
      const markers = {
        owner: "PRESERVED_DEPENDENCY_DIGEST_" + f.firstExecutionId,
        nested: "PRESERVED_DEPENDENCY_DIGEST_" + f.nestedExecutionId,
        inherited: "INHERITED_COPY_", fresh: freshBody,
        rawOutput: "SELECTED_TRANSITIVE_TOOL_ONLY", rawSummary, rawTail, outOfScope: UNSELECTED_SOURCE,
      };
      const counts = Object.fromEntries(Object.entries(markers).map(([key, marker]) => [key, occurrences(visible, marker)]));
      expect(counts).toEqual({owner: 1, nested: 1, inherited: 0, fresh: 1, rawOutput: 0, rawSummary: 0, rawTail: 0, outOfScope: 0});

      return {text: JSON.stringify({decision: {
        action: "report_gaps", reviewScopeId: audit.auditScope.reviewScopeId, summary: "Further evidence is needed.",
        gaps: [{kind: "missing_evidence", subjectRefs: [], factRefs: [], evidenceRefs: [], summary: "An independent check is missing."}],
        audit: {evidenceAssessments: ids.map(evidenceRef => ({evidenceRef, status: "does_not_establish", finding: "A single observation is insufficient."})),
          completionAssessment: {status: "gap", evidenceRefs: [], finding: "The full objective is unverified."}},
      }}), meta: {}};
    });
    const result = await GENERIC_REVIEWER_EXECUTOR.execute({context: f.request, call: f.reviewer,
      ledger: f.ledger, availableChildRoleIds: []});
    expect(result).toMatchObject({kind: "terminal", receipt: {verdict: "report_gaps"}});
    expect(f.gateway.invoke).toHaveBeenCalledTimes(1);
  });

test("a verified digest is retained whole or omitted with a gap, even beside a much larger fresh observation", async () => {
  const f = await reviewFixture(true, {summary: freshSummary, body: "A new observation. ".repeat(300)});
  function project(maxTokens: number) {
    return projectReviewerReviewSnapshot({requestId: f.requestId, requestObjective: f.prompt, ledger: f.ledger,
      call: f.reviewer, contextCompactionStore: f.request.contextCompactionStore, referenceDataBudget: {maxTokens}, trace: false});
  }
  const full = project(100_000);
  const ids = [f.firstExecutionId, f.nestedExecutionId];
  const verified = ids.map(id => full.evidence.find(item => item.evidenceRef === id)!.referenceData!);
  expect(verified.map(body => JSON.parse(body).source.sourceRef)).toEqual(ids);
  const minimum = verified.reduce((sum, body) => sum + estimateReferenceDataTokens(body), 0);
  const reserved = project(minimum + 50);
  expect(ids.map(id => reserved.evidence.find(item => item.evidenceRef === id)!.referenceData)).toEqual(verified);
  for (const maxTokens of [0, 80]) {
    const tight = project(maxTokens);
    for (const [index, id] of ids.entries()) {
      const body = tight.evidence.find(item => item.evidenceRef === id)!.referenceData;
      expect(body === undefined || body === verified[index]).toBe(true);
    }
    expect(tight.projectionComplete).toBe(false);
    expect(JSON.stringify(createReviewerDecisionFormat(tight).schema)).not.toContain('"pass"');
  }
});

test("ordinary adapter text that resembles a compacted evidence envelope retains ordinary budget limits", () => {
  const raw = JSON.stringify({kind: "runtime_reviewer_compacted_evidence_v1", source: {digest: "unverified ".repeat(2_000)}});
  const snapshot = projectReviewerFinalEvidence([{executionId: "execution-1", outcome: "succeeded",
    observedEffect: "observation", summary: "An adapter supplied JSON", referenceData: raw, subjectRef: "call:call-2"}], {maxTokens: 100});
  expect(snapshot.evidence[0]!.referenceData).toContain("[runtime projection omitted");
  expect(snapshot.evidence[0]!.referenceData).not.toBe(raw);
  expect(snapshot.projectionComplete).toBe(false);
});

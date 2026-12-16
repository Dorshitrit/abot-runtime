import { beforeEach, expect, test } from "vitest";
import { configureDebugLogger } from "../observability/debug-logger.js";
import { buildAuditorDecisionInput } from "../steps/auditor-decision/input.js";
import type {
  AuditorAssignment,
  AuditorCapabilityEvidence,
} from "../steps/auditor-decision/contracts.js";
import { fingerprintAuditorEvidence } from "../steps/auditor-decision/evidence-inventory.js";
import { createAuditorRunnerFixture } from "./support/auditor-runner-fixture.js";

type RepresentedEvidence = Partial<AuditorCapabilityEvidence> & {
  representedFields?: Record<string, readonly (string | number)[]>;
};

beforeEach(() => configureDebugLogger({ enabled: false }));

function originalEvidence(): AuditorCapabilityEvidence {
  const body = "ORIGINAL_MUTATION_BODY:" + "x".repeat(17_000);
  const references = [
    { kind: "tool_target" as const, target: "task/index.html" },
  ];
  return {
    kind: "capability_result",
    executionId: "capability-execution-1",
    capabilityId: "fixture.write",
    declaredEffect: "mutation",
    outcome: "succeeded",
    observedEffect: "mutation",
    references,
    adapterResult: {
      kind: "registered_tool_execution_result_v1",
      authority: "registered_plugin",
      status: "executed",
      result: {
        ok: true,
        tool: "fixture.write",
        content: "Committed the complete artifact.",
        producedNewInformation: true,
        change: { content: body },
      },
      references,
    },
  };
}

function reviewRepresentation(source: readonly AuditorCapabilityEvidence[]) {
  const { request } = createAuditorRunnerFixture(() => {
    throw new Error("unexpected_model_invocation");
  });
  const assignment: AuditorAssignment = {
    auditId: "call-2",
    callerCallId: "call-1",
    target: request.prompt,
    sourceRevision: 3,
    criterionIds: ["request_completion"],
    criteria: [
      {
        criterionId: "request_completion",
        description: "Verify the artifacts.",
      },
    ],
    workFingerprint: "unchanged-canonical-work",
    inventory: source.map((entry) => ({
      executionId: entry.executionId,
      callId: "call-1",
      invocationAttempt: 1,
      capabilityId: entry.capabilityId,
      declaredEffect: entry.declaredEffect,
      outcome: entry.outcome,
      observedEffect: entry.observedEffect,
      summaryPreview: {
        text: "Preview",
        originalChars: 7,
        truncated: false,
      },
      targetPreviews: [],
      referenceCount: entry.references?.length ?? 0,
      omittedReferencePreviewCount: 0,
      exactEvidenceChars: JSON.stringify(entry).length,
      evidenceFingerprint: fingerprintAuditorEvidence(entry),
    })),
    selectedEvidenceIds: source.map(({ executionId }) => executionId),
    reviewedBundleFingerprints: [],
    reviewedEvidenceBundles: [],
    pendingEvidenceIds: null,
    evidence: source,
    availableEvidenceCount: source.length,
    omittedEvidenceCount: 0,
  };
  const input = buildAuditorDecisionInput(request, assignment, "review");
  const proof = input.context.messages
    .filter(({ role }) => role === "user")
    .map(({ content }) => {
      try {
        return JSON.parse(content);
      } catch {
        return null;
      }
    })
    .find(
      (value) => value?.kind === "runtime_execution_agent_auditor_evidence_v1",
    );
  return proof.evidence as RepresentedEvidence[];
}

function resolvePath(
  root: unknown,
  path: readonly (string | number)[],
): unknown {
  return path.reduce<unknown>(
    (value, segment) => (value as Record<string | number, unknown>)[segment],
    root,
  );
}

test("represents exact registered mutation supplements once without changing original evidence", () => {
  const original = originalEvidence();
  const before = JSON.stringify(original);
  const fingerprint = fingerprintAuditorEvidence(original);
  const [represented] = reviewRepresentation([original]);
  expect(represented!.adapterResult).toEqual(original.adapterResult);
  expect(represented).not.toHaveProperty("assessment");
  expect(represented).not.toHaveProperty("content");
  expect(represented).not.toHaveProperty("summary");
  expect(represented!.references).toBeUndefined();
  expect(represented!.representedFields).toEqual({
    references: ["references"],
  });
  for (const [field, path] of Object.entries(represented!.representedFields!)) {
    expect(resolvePath(represented!.adapterResult, path)).toEqual(
      original[field as keyof AuditorCapabilityEvidence],
    );
  }
  expect(
    JSON.stringify(represented).split("ORIGINAL_MUTATION_BODY:"),
  ).toHaveLength(2);
  expect(JSON.stringify(original)).toBe(before);
  expect(fingerprintAuditorEvidence(original)).toBe(fingerprint);
});

test.each(["content", "change.content"])("audit paths resolve after removing a preview contained in %s", (field) => {
  const original = originalEvidence();
  const adapter = original.adapterResult;
  if (adapter.kind !== "registered_tool_execution_result_v1") throw new Error("expected registered result");
  const preview = field === "content" ? "complete artifact" : "ORIGINAL_MUTATION_BODY:";
  const retained = { operation: "write", outputPreviewTruncated: true };
  const data = { ...adapter.result.data, eventMeta: { ...retained, outputPreview: preview } };
  const evidence = {
    ...original,
    assessment: { content: preview },
    adapterResult: { ...adapter, result: { ...adapter.result, data } },
  };
  const fingerprint = fingerprintAuditorEvidence(evidence);
  const [shown] = reviewRepresentation([evidence]);
  expect(shown!.adapterResult).toEqual({
    ...adapter,
    result: { ...adapter.result, data: { ...adapter.result.data, eventMeta: retained } },
  });
  expect(shown!.assessment).toEqual(evidence.assessment);
  expect(shown!.representedFields).toEqual({ references: ["references"] });
  expect(resolvePath(shown!.adapterResult, shown!.representedFields!.references!)).toEqual(original.references);
  expect(fingerprintAuditorEvidence(evidence)).toBe(fingerprint);
});

test("finds exact generic nodes with literal object keys and array indices", () => {
  const original = originalEvidence();
  const generic: AuditorCapabilityEvidence = {
    ...original,
    adapterResult: {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: true,
      payload: { "arbitrary/~": [original.references!.map((ref) => ({ ...ref }))] },
    },
  };
  const [represented] = reviewRepresentation([generic]);
  expect(represented!.representedFields).toEqual({
    references: ["payload", "arbitrary/~", 0],
  });
  expect(represented!.references).toBeUndefined();
  expect(resolvePath(represented!.adapterResult, represented!.representedFields!.references!)).toEqual(original.references);
  expect(represented!.adapterResult).toEqual(generic.adapterResult);
});

test("preserves nonidentical supplements, including whitespace and extra references", () => {
  const original = originalEvidence();
  const supplemented = {
    ...original,
    assessment: { content: "A separate finding.\n", summary: "Finding. " },
    references: [
      ...original.references!,
      { kind: "tool_target" as const, target: "extra.txt" },
    ],
  };
  const [represented] = reviewRepresentation([supplemented]);
  expect(represented!.representedFields).toBeUndefined();
  expect(represented).toEqual(supplemented);
});

test("never substitutes proof from another execution or rewrites duplicates inside the original adapter", () => {
  const original = originalEvidence();
  const other: AuditorCapabilityEvidence = {
    ...original,
    executionId: "capability-execution-2",
    assessment: { content: "Committed the complete artifact." },
    adapterResult: {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: true,
      payload: { unrelated: "another observation", repeated: ["same", "same"] },
    },
  };
  const [, represented] = reviewRepresentation([original, other]);
  expect(represented!.assessment).toEqual(other.assessment);
  expect(represented!.adapterResult).toEqual(other.adapterResult);
  expect(represented!.representedFields).toBeUndefined();
});

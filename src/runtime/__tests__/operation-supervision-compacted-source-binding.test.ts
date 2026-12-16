import { afterEach, beforeEach, expect, test } from "vitest";
import { RESULT_SUMMARY_MAX_LENGTH, type ResultContent } from "../../capabilities/result-content.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { resolveCompactedOperationSupervisionEvidence } from "../context/operation-supervision-compacted-evidence.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import {
  compactedSourceFixture,
  nativeExecutionSource,
  settledSource,
} from "./support/compacted-execution-source-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

function supervisionSourceFixture(
  policy: "EA" | "SUPER",
  content = "Artifact written.",
  summary?: string,
  supplements?: { assessment: ResultContent; change: ResultContent },
) {
  const original = settledSource();
  if (original.adapterResult?.kind !== "registered_tool_execution_result_v1")
    throw new Error("expected_registered_result");
  const result = {
    ...original,
    ...(supplements ? { assessment: supplements.assessment } : {}),
    adapterResult: {
      ...original.adapterResult,
      result: {
        ...original.adapterResult.result,
        content,
        ...(summary ? { summary } : {}),
        ...(supplements ? { change: supplements.change } : {}),
      },
    },
  };
  const { adapterResult, ...receipt } = result;
  const acceptedAction = {
    executionId: result.executionId,
    capabilityId: result.capabilityId,
    controls: { path: "artifact.txt" },
    declaredEffect: result.declaredEffect,
    workingDirectory: ".",
  };
  const evidence = {
    kind: "embedded_exact_result" as const,
    receipt,
    acceptedAction,
    adapterResult,
  };
  const roleId = policy === "EA" ? "supervisor" : "worker";
  const consumer =
    policy === "EA"
      ? ("execution.decision" as const)
      : ("worker.decision" as const);
  const source =
    policy === "EA"
      ? nativeExecutionSource(result)
      : createCapabilityResultCompactionSource({ ...result, acceptedAction });
  const f = compactedSourceFixture(
    [result],
    { roleId, allowedConsumers: [consumer] },
    [source],
  );
  const context = {
    requestId: f.request.requestId,
    call: { roleId, callId: result.callId },
    sourceRevision: 8,
    consumer,
  };
  return {
    ...f,
    result,
    source,
    evidence,
    context,
    compaction: { store: f.store, checkpoint: f.checkpoint },
  };
}

test.each(["EA", "SUPER"] as const)(
  "%s supervision binds its compacted reference to exact stored source bytes",
  (policy) => {
    const f = supervisionSourceFixture(policy);
    const result = resolveCompactedOperationSupervisionEvidence(
      f.result.executionId,
      f.evidence,
      f.context,
      f.compaction,
    );
    expect(result).toMatchObject({
      kind: "compacted_capability_result_reference",
      sourceRef: f.source.sourceRef,
      sourceFingerprint: f.source.sourceFingerprint,
      acceptedAction: f.evidence.acceptedAction,
    });
    expect(result).not.toHaveProperty("adapterResult");
    expect(
      f.store.materializeSource(result!.sourceRef, result!.sourceFingerprint),
    ).toEqual(f.source);
  },
);

test.each(["EA", "SUPER"] as const)(
  "%s compacted receipt does not re-embed a full result under summary",
  (policy) => {
    const content = "FULL_RESULT_BODY:" + "source detail ".repeat(500);
    const f = supervisionSourceFixture(policy, content);
    const sourceBefore = f.store.materializeSource(
      f.source.sourceRef,
      f.source.sourceFingerprint,
    );
    const projected = resolveCompactedOperationSupervisionEvidence(
      f.result.executionId,
      f.evidence,
      f.context,
      f.compaction,
    );
    expect(projected).toBeDefined();
    expect(projected!.receipt).toMatchObject({
      executionId: f.result.executionId,
      outcome: f.result.outcome,
      observedEffect: f.result.observedEffect,
    });
    expect(projected!.receipt).not.toHaveProperty("summary");
    expect(JSON.stringify(projected)).not.toContain(content);
    expect(f.evidence.receipt).not.toHaveProperty("summary");
    expect(sourceBefore?.content.split(content)).toHaveLength(2);
    expect(
      f.store.materializeSource(f.source.sourceRef, f.source.sourceFingerprint),
    ).toEqual(sourceBefore);
  },
);

test.each(["EA", "SUPER"] as const)(
  "%s preserves independent summary supplements after result compaction",
  (policy) => {
    for (const summary of [
      "Output with a caveat.",
      "Full output",
      "Full output\n",
    ]) {
      const f = supervisionSourceFixture(policy, "Full output ", summary);
      const projected = resolveCompactedOperationSupervisionEvidence(
        f.result.executionId,
        f.evidence,
        f.context,
        f.compaction,
      );
      expect(projected!.receipt.summary).toBe(summary);
    }
  },
);

test.each(["EA", "SUPER"] as const)(
  "%s verified compaction carries distinct short producer and runtime findings without raw bodies",
  (policy) => {
    const long = "L".repeat(RESULT_SUMMARY_MAX_LENGTH + 1);
    for (const assessment of [
      { content: long, summary: "Runtime finding." },
      { content: long },
      { content: "Runtime finding." },
    ]) {
      const f = supervisionSourceFixture(policy, "Raw result", "Result finding.", {
        assessment,
        change: { content: "Raw edit", summary: "Edit finding." },
      });
      const projected = resolveCompactedOperationSupervisionEvidence(
        f.result.executionId, f.evidence, f.context, f.compaction,
      );
      expect(projected?.receipt).toMatchObject({
        summary: "Result finding.",
        change: { content: "Edit finding." },
      });
      const expected = assessment.summary ?? (assessment.content === long ? undefined : assessment.content);
      expect(projected?.receipt.assessment?.content).toBe(expected);
      expect(JSON.stringify(projected)).not.toMatch(/Raw edit|Raw result|LLLL/);
      expect(f.source.content).toContain(assessment.content);
      expect(f.source.content).toContain("Raw edit");
    }
  },
);

test.each(["EA", "SUPER"] as const)(
  "%s supervision does not borrow a different call, request, revision, consumer or source",
  (policy) => {
    const f = supervisionSourceFixture(policy);
    const changedContexts = [
      { ...f.context, requestId: "other-request" },
      { ...f.context, call: { ...f.context.call, callId: "other-call" } },
      { ...f.context, call: { ...f.context.call, roleId: "other-role" } },
      { ...f.context, sourceRevision: f.checkpoint.sourceRevision - 1 },
      { ...f.context, consumer: "tool_payload.raw" as const },
      { ...f.context, consumer: undefined },
    ];
    for (const context of changedContexts)
      expect(
        resolveCompactedOperationSupervisionEvidence(
          f.result.executionId,
          f.evidence,
          context,
          f.compaction,
        ),
      ).toBeUndefined();
    expect(
      resolveCompactedOperationSupervisionEvidence(
        "another-execution",
        f.evidence,
        f.context,
        f.compaction,
      ),
    ).toBeUndefined();
    const stale = {
      ...f.checkpoint,
      sourceDigests: f.checkpoint.sourceDigests.map((source) => ({
        ...source,
        sourceFingerprint: hash("stale"),
      })),
    };
    expect(
      resolveCompactedOperationSupervisionEvidence(
        f.result.executionId,
        f.evidence,
        f.context,
        { ...f.compaction, checkpoint: stale },
      ),
    ).toBeUndefined();
    expect(
      resolveCompactedOperationSupervisionEvidence(
        f.result.executionId,
        {
          ...f.evidence,
          receipt: { ...f.evidence.receipt, invocationAttempt: 9 },
        },
        f.context,
        f.compaction,
      ),
    ).toBeUndefined();
    expect(
      resolveCompactedOperationSupervisionEvidence(
        f.result.executionId,
        {
          ...f.evidence,
          receipt: { ...f.evidence.receipt, assessment: { content: "Other evidence" } },
        },
        f.context,
        f.compaction,
      ),
    ).toBeUndefined();
    expect(
      resolveCompactedOperationSupervisionEvidence(
        f.result.executionId,
        f.evidence,
        f.context,
        undefined,
      ),
    ).toBeUndefined();
  },
);

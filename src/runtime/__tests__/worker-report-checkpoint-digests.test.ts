import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createWorkerReportDigestProjection } from "../context/super-worker-report-checkpoint-digests.js";
import { workerReportCheckpointDigestFixture } from "./support/worker-report-checkpoint-digests-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("an inherited four-source Worker checkpoint reaches each receiving model once without restoring omitted source text", async () => {
  const { digests, plannerInput, secondInput, firstResult, secondResult } = await workerReportCheckpointDigestFixture();
  for (const [recipient, messages] of [["Planner", plannerInput.messages], ["second Worker", secondInput.messages]] as const) {
    const input = JSON.stringify(messages);
    expect(input).not.toContain("OMITTED_SOURCE_PAYLOAD_");
    for (const { sourceRef, sourceFingerprint, digest } of digests) {
      expect(input).toContain(sourceRef);
      expect(input).toContain(sourceFingerprint);
      expect.soft(input.split(digest).length - 1, `${recipient}: ${sourceRef}`).toBe(1);
    }
  }
  if (!Array.isArray(plannerInput.messages)) throw new Error("Expected the Planner's gateway messages.");
  const children = plannerInput.messages.filter((message) => message.role === "user").flatMap((message) => {
    try { return [JSON.parse(message.content)]; } catch { return []; }
  });
  const reportFor = (ref: string) => {
    const child = children.find((row) => row?.kind === "runtime_child_result" && row.resultRef === ref);
    const { dependencyResultRefs, ...report } = JSON.parse(child.summary);
    expect(dependencyResultRefs).toEqual(child.evidence.dependencyResults.map((row: { resultRef: string }) => row.resultRef));
    expect(report).not.toHaveProperty("evidence");
    return { ...report, evidence: child.evidence };
  };
  const owner = reportFor(firstResult.resultRef);
  const dependent = reportFor(secondResult.resultRef);
  expect(owner).toEqual(JSON.parse(firstResult.summary));
  const checkpoint = dependent.evidence.dependencyResults[0].semanticCheckpoints[0];
  expect(checkpoint.sourceDigests).toEqual(digests.map(({ sourceRef, sourceFingerprint }) => ({
    sourceRef, sourceFingerprint,
    digestReference: { resultRef: firstResult.resultRef, field: "evidence.requestToolResults.semanticCheckpoint.coveredSources" },
  })));
  checkpoint.sourceDigests = owner.evidence.requestToolResults.semanticCheckpoint.coveredSources;
  expect(dependent).toEqual(JSON.parse(secondResult.summary));
});

test("rewording one digest at the same source fingerprint and revision preserves both accounts", async () => {
  const revised = "Updated interpretation of the first inspection.";
  const { digests, plannerInput, secondInput } = await workerReportCheckpointDigestFixture(revised);
  for (const messages of [plannerInput.messages, secondInput.messages]) {
    const input = JSON.stringify(messages);
    expect(input).not.toContain("OMITTED_SOURCE_PAYLOAD_");
    expect(input.split(digests[0]!.digest)).toHaveLength(2);
    expect(input.split(revised)).toHaveLength(2);
    for (const unchanged of digests.slice(1)) expect(input.split(unchanged.digest)).toHaveLength(2);
  }
});

test.each(["absent", "cropped"] as const)("a %s owner keeps the dependent Worker's original checkpoint in full", async mode => {
  const { head, planner, originalChildren, digests, firstResult, secondResult } = await workerReportCheckpointDigestFixture();
  const originalOwner = originalChildren.find(message => JSON.parse(message.content).resultRef === firstResult.resultRef)!;
  const originalDependent = originalChildren.find(message => JSON.parse(message.content).resultRef === secondResult.resultRef)!;
  if (originalOwner.role !== "user") throw new Error("Expected a reference-data message for the returned Worker.");
  const ownerEnvelope = JSON.parse(originalOwner.content);
  const firstDigest = digests[0]!.digest;
  const croppedSummary = firstResult.summary.slice(0, firstResult.summary.indexOf(firstDigest) + firstDigest.length);
  expect(croppedSummary).toContain(firstDigest);
  expect(croppedSummary).not.toContain(digests.at(-1)!.digest);
  const croppedOwner = { ...originalOwner, content: JSON.stringify({ ...ownerEnvelope, summary: croppedSummary }) };
  const input = mode === "cropped" ? [croppedOwner, originalDependent] : [originalDependent];
  const projected = createWorkerReportDigestProjection(head, planner.callId)(input);
  expect(projected).toEqual(input);
  const dependent = projected.at(-1)!.content;
  expect(dependent).toBe(originalDependent.content);
  expect(dependent).not.toContain("OMITTED_SOURCE_PAYLOAD_");
  for (const { digest } of digests) expect(dependent.split(digest)).toHaveLength(2);
});

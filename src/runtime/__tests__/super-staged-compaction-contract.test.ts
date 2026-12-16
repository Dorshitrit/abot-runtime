import { dependencyResultSourceRef } from "../context/semantic-compaction/super-dependency-result-source.js";
import { expect, test } from "vitest";
import {
  stagedSuperFixture,
  STAGED_FACT,
  STAGED_RAW_MARKER,
} from "./support/super-staged-compaction-fixture.js";

test.each([false, true])(
  "S5–S8: SUPER preserves staged rejection, evidence, compaction and review (Planner=%s)",
  async (throughPlanner) => {
    const fixture = stagedSuperFixture(throughPlanner);
    await expect(fixture.run()).resolves.toMatchObject({ output: STAGED_FACT });
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    expect(fixture.execute.mock.calls.map(([input]) => input.controls)).toEqual(
      [{ query: "first-observation" }, { query: "second-observation" }],
    );
    const controls = fixture.calls.filter(
      ({ step }) => step === "capability.controls",
    );
    expect(controls).toHaveLength(3);
    expect(JSON.stringify(controls)).not.toContain(
      "controlsEvidenceExecutionIds",
    );
    expect(JSON.stringify(controls[2]!.messages)).toContain(
      "runtime_semantic_compaction_checkpoint_v2",
    );
    expect(JSON.stringify(controls[2]!.messages)).not.toContain(
      STAGED_RAW_MARKER,
    );
    const compactions = fixture.calls.filter(({ step }) =>
      step.startsWith("super.compact."),
    );
    expect(fixture.calls.some(({ step }) => step === "context.compact")).toBe(
      false,
    );
    const coverage = compactions.filter(
      ({ step }) => step === "super.compact.coverage",
    );
    const content = compactions.filter(
      ({ step }) => step === "super.compact.content",
    );
    expect(coverage.length).toBeGreaterThan(2);
    expect(content).toHaveLength(coverage.length);
    const slices = coverage.map(({ messages }, index) => {
      const capsule = JSON.parse(messages[1]!.content).baseCapsule;
      expect(
        JSON.parse(content[index]!.messages[1]!.content).baseCapsule,
      ).toEqual(capsule);
      return capsule.sourceSlice;
    });
    for (const sourceRef of new Set(slices.map((slice) => slice.sourceRef))) {
      const windows = slices.filter((slice) => slice.sourceRef === sourceRef);
      const source = fixture.request.contextCompactionStore!.materializeSource(
        sourceRef,
        windows[0]!.sourceFingerprint,
      )!;
      expect(windows.map((window) => window.content).join("")).toBe(
        source.content,
      );
      expect(windows[0]!.range.startByte).toBe(0);
      for (let index = 1; index < windows.length; index++)
        expect(windows[index]!.range.startByte).toBe(
          windows[index - 1]!.range.endByteExclusive,
        );
      expect(windows.at(-1)!.range.endByteExclusive).toBe(
        Buffer.byteLength(source.content),
      );
    }
    const checkpoints =
      fixture.request.contextCompactionStore!.snapshot!().checkpoints;
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.sourceDigests).toHaveLength(2);
    for (const { digest } of checkpoints[0]!.sourceDigests)
      expect(digest).toContain(STAGED_FACT);
    const result = fixture.calls.find(({ messages }) => messages.some(({ content }) =>
      content.includes("runtime_worker_execution_report_v1")))!;
    const child = result.messages.map(({ content }) => {
      try { return JSON.parse(content); } catch { return {}; }
    }).find(({ kind, roleId }) => kind === "runtime_child_result" && roleId === "worker");
    const report = JSON.parse(child.summary);
    expect(report.kind).toBe("runtime_worker_execution_report_v1");
    expect(JSON.stringify(report)).toContain(STAGED_FACT);
    expect(JSON.stringify(report)).not.toContain(STAGED_RAW_MARKER);
    const reviewerIndex = fixture.calls.findIndex(
      ({ step }) => step === "reviewer.decision",
    );
    expect(reviewerIndex).toBeGreaterThan(fixture.calls.indexOf(result));
    expect(JSON.stringify(fixture.calls[reviewerIndex]!.messages)).toContain(
      "report.txt",
    );
    const resumedSupervisor = fixture.calls
      .slice(reviewerIndex + 1)
      .find(({ step }) => step === "supervisor.decision")!;
    expect(JSON.stringify(resumedSupervisor.messages)).toContain(
      "reviewer_verdict_v1",
    );
    const reviewerReceipt = resumedSupervisor.messages
      .filter(({ content }) => content.startsWith("{"))
      .map(({ content }) => JSON.parse(content))
      .find(({ reviewerVerdict }) => reviewerVerdict);
    expect(reviewerReceipt).toMatchObject({
      kind: "runtime_child_result",
      roleId: "reviewer",
      outcome: "completed",
      resultRef: expect.any(String),
      reviewerVerdict: { kind: "reviewer_verdict_v1", verdict: "pass" },
    });
    const plannerCalls = fixture.calls.filter(
      ({ step }) => step === "planner.decision",
    );
    expect(plannerCalls).toHaveLength(throughPlanner ? 2 : 0);
    if (throughPlanner)
      expect(JSON.stringify(plannerCalls[1]!.messages)).toContain(
        "work_result_v1",
      );
    expect(
      fixture.events.filter(
        ({ name }) => name === "context.compaction.completed",
      ),
    ).toHaveLength(2);
  },
);

test("S8: multiple Workers preserve separate evidence through independent SUPER stages and the full Planner review chain", async () => {
  const fixture = stagedSuperFixture(true, {
    twoWorkers: true,
  });
  await expect(fixture.run()).resolves.toMatchObject({ output: STAGED_FACT });
  expect(fixture.execute).toHaveBeenCalledTimes(4);
  expect(fixture.execute.mock.calls.map(([input]) => input.controls)).toEqual([
    { query: "first-observation" },
    { query: "second-observation" },
    { query: "first-observation" },
    { query: "second-observation" },
  ]);
  const checkpoints =
    fixture.request.contextCompactionStore!.snapshot!().checkpoints;
  expect(checkpoints).toHaveLength(2);
  expect(new Set(checkpoints.map(({ callId }) => callId)).size).toBe(2);
  const sourceRefs = checkpoints.flatMap(({ sourceDigests }) =>
    sourceDigests.map(({ sourceRef }) => sourceRef),
  );
  expect(
    sourceRefs.filter((ref) => ref.startsWith("capability-execution-")),
  ).toEqual([
    "capability-execution-1",
    "capability-execution-2",
    "capability-execution-3",
    "capability-execution-4",
  ]);
  const supervisionRefs = sourceRefs.filter((ref) =>
    ref.startsWith("operation-supervision-evidence:"),
  );
  expect(supervisionRefs).toHaveLength(0);
  const plannerCalls = fixture.calls.filter(({ step }) => step === "planner.decision");
  expect(plannerCalls).toHaveLength(2);
  const children = plannerCalls[1]!.messages.flatMap(({ content }) => {
    if (!content.startsWith("{")) return [];
    const child = JSON.parse(content);
    return child.kind === "runtime_child_result" && child.roleId === "worker" ? [child] : [];
  });
  expect(children.map(child => child.resultRef)).toEqual(["result-1", "result-2"]);
  const reports = children.filter(child => !child.summaryProjection).map(child => {
    const report = JSON.parse(child.summary);
    const covered = child.evidence.requestToolResults.semanticCheckpoint.coveredSources;
    const checkpoint = checkpoints.find(entry => entry.callId === report.callId)!;
    for (const source of checkpoint.sourceDigests) {
      if (source.sourceRef !== dependencyResultSourceRef("result-1")) {
        expect(covered).toContainEqual(source);
        continue;
      }
      const { digest, ...identity } = source;
      expect(covered).toContainEqual({ ...identity, digestReference: { resultRef: "result-1", field: "summary" } });
      expect(covered).not.toContainEqual(source);
      expect(children.filter(entry => entry.resultRef === "result-1")).toMatchObject([{
        summary: digest, summaryProjection: { kind: "compacted_result_handoff", ...identity },
      }]);
    }
    return { ...report, evidence: child.evidence };
  });
  expect(reports.map(report => report.callId)).toEqual(["call-4"]);
  expect(reports.flatMap((report) => report.executionOutcomes.map(({ executionId }: { executionId: string }) => executionId)))
    .toEqual(["capability-execution-3", "capability-execution-4"]);
  for (const report of reports) {
    expect(JSON.stringify(report)).toContain(STAGED_FACT);
    expect(JSON.stringify(report)).not.toContain(STAGED_RAW_MARKER);
  }
  expect(sourceRefs.filter((ref) => ref.startsWith("dependency-result:"))).toEqual([dependencyResultSourceRef("result-1")]);
  expect(new Set(sourceRefs).size).toBe(5);
  expect(checkpoints.map(({ sourceDigests }) => sourceDigests.length)).toEqual([
    2, 3,
  ]);
  for (const checkpoint of checkpoints) {
    expect(checkpoint.continuation.currentState).toBe(STAGED_FACT);
    expect(
      checkpoint.sourceDigests.every(({ digest }) =>
        digest.includes(STAGED_FACT),
      ),
    ).toBe(true);
  }
  const compactCalls = fixture.calls.filter(({ step }) => step === "super.compact.continuation");
  expect(compactCalls).toHaveLength(4);
  const wholeSources = fixture.calls.filter(({ step }) => step === "super.compact.whole_source");
  expect(wholeSources.map(({ messages }) => JSON.parse(messages[1]!.content).sourceSlice.sourceRef))
    .toEqual([dependencyResultSourceRef("result-1")]);
  expect(
    fixture.events.filter(
      ({ name }) => name === "context.compaction.completed",
    ),
  ).toHaveLength(4);
  const plannerResult = plannerCalls
    .at(-1)!
    .messages.map(({ content }) => content)
    .join("\n");
  expect(plannerResult).toContain("result-1");
  expect(plannerResult).toContain("result-2");
  const reviewer = fixture.calls.find(
    ({ step }) => step === "reviewer.decision",
  )!;
  expect(JSON.stringify(reviewer.messages)).toContain(STAGED_FACT);
  const afterReview = fixture.calls.slice(fixture.calls.indexOf(reviewer) + 1);
  expect(afterReview.map(({ step }) => step)).toEqual([
    "supervisor.decision",
    "supervisor.response",
  ]);
});

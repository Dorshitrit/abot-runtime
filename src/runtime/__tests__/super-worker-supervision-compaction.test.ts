import { expectCompactedSupervisionReference } from "./support/compacted-supervision-assertions.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { supervisorFormatName } from "./support/supervisor-model-phases.js";
import { createSemanticCompactionSha256Fingerprint } from "../context/semantic-compaction/contracts.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import {
  supervisionStagedFixture,
  STAGED_FACT,
  STAGED_RAW_MARKER,
} from "./support/supervision-staged-fixture.js";
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test.each([
  { label: "generic independent summary", registeredResult: undefined },
  {
    label: "registered output alias",
    registeredResult: "aliased-summary" as const,
  },
  {
    label: "registered independent summary",
    registeredResult: "independent-summary" as const,
  },
])(
  "S11/S12/S13: full SUPER chain preserves $label without widening Controls",
  async ({ registeredResult }) => {
    const f = supervisionStagedFixture("supervisor-worker-v1", {
      registeredResult,
    });
    await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(
      f.calls.filter(({ step }) => step === "context.compact"),
    ).toHaveLength(0);
    expect(new Set(f.calls.map(({ step }) => step).filter((step) => step.startsWith("super.compact."))))
      .toEqual(new Set(["super.compact.whole_source"]));
    const stages: string[] = [];
    for (const call of f.calls) {
      const capsule = call.messages.flatMap(({ content }) => {
        try {
          const p = JSON.parse(content);
          return p.kind === "runtime_operation_supervision_evidence_v1"
            ? [p]
            : [];
        } catch {
          return [];
        }
      })[0];
      if (capsule) {
        stages.push(`${call.step}:${capsule.entries[0].notice.stage}`);
        const task = '"objective":' + JSON.stringify(f.request.prompt);
        expect(call.messages.filter(({ content }) => content.includes(task))).toHaveLength(1);
        expect(capsule.entries[0].evidence).toMatchObject({
          kind: "compacted_capability_result_reference",
          acceptedAction: { controls: { query: "same-observation" } },
        });
        expectCompactedSupervisionReference(
          call.messages,
          capsule.entries[0].evidence,
          "capability-execution-3",
          STAGED_FACT,
        );
        const evidence = capsule.entries[0].evidence;
        expect(JSON.stringify(capsule)).not.toContain(STAGED_RAW_MARKER);
        if (registeredResult) {
          expect(JSON.stringify(call.messages)).not.toContain(
            f.registeredOutput,
          );
          const source = f.request.contextCompactionStore!.materializeSource(
            evidence.sourceRef,
            evidence.sourceFingerprint,
          )!;
          expect(source.content).toContain(f.registeredOutput);
          expect(
            createSemanticCompactionSha256Fingerprint(source.content),
          ).toBe(evidence.sourceFingerprint);
          const stored = JSON.parse(source.content);
          expect(stored).not.toHaveProperty("summary");
          expect(stored.adapterResult.result.content).toBe(f.registeredOutput);
          expect(source.content.split(f.registeredOutput)).toHaveLength(2);
          expect(stored.assessment?.summary).toBe(
            registeredResult === "aliased-summary" ? undefined : STAGED_FACT,
          );
        }
        expect(evidence.receipt).not.toHaveProperty("summary");
        if (registeredResult === "aliased-summary") {
          expect(evidence.receipt).not.toHaveProperty("assessment");
        } else {
          expect(evidence.receipt.assessment).toEqual({ content: STAGED_FACT });
        }
        expect(
          f.counted.some(
            (counted) =>
              counted.step === call.step &&
              JSON.stringify(counted.messages) ===
                JSON.stringify(call.messages),
          ),
        ).toBe(true);
      }
      if (
        [
          "planner.decision",
          "reviewer.decision",
          "supervisor.decision",
          "supervisor.response",
        ].includes(call.step)
      ) {
        expect(capsule).toBeUndefined();
      }
    }
    expect(stages).toEqual([
      "worker.decision:warning",
      "capability.controls:warning",
      "worker.decision:intervention",
    ]);
    const handoff = f.calls.filter(({ step }) => step === "planner.decision")
      .flatMap(({ messages }) => messages).flatMap(({ content }) => {
        try { const capsule = JSON.parse(content); return capsule.kind === "runtime_child_result" ? [capsule] : []; }
        catch { return []; }
      }).find(child => JSON.parse(child.summary).kind === "runtime_worker_execution_report_v1");
    expect(handoff.evidence.operationSupervision.entries[0].notice.stage).toBe("intervention");
    expect(handoff.evidence.operationSupervision.entries[0].evidence).toMatchObject({
      kind: "compacted_capability_result_reference", sourceRef: "capability-execution-3",
    });
    expect(JSON.stringify(handoff)).not.toContain(STAGED_RAW_MARKER);
    expect(
      f.calls.filter(({ step }) => step === "capability.controls"),
    ).toHaveLength(4);
    for (const [input] of f.invoke.mock.calls.filter(([input]) => input.modelStep === "capability.controls")) {
      expect(JSON.stringify(input.format)).not.toContain('"capabilityId"');
      expect(JSON.stringify(input.format)).not.toContain('"intent"');
      const assignment = (input.messages as readonly { content: string }[]).flatMap(({ content }) => {
        try { const value = JSON.parse(content); return value.kind === "runtime_worker_capability_execution_assignment" ? [value] : []; }
        catch { return []; }
      });
      expect(assignment).toHaveLength(1);
      expect(assignment[0].pendingCapabilitySelection.capabilityId).toBe("inspect_record");
    }
    expect(f.execute.mock.calls.map(([input]) => input.controls)).toEqual([
      { query: "same-observation" },
      { query: "same-observation" },
      { query: "same-observation" },
    ]);
    const chain = f.calls
      .map(({ step }) => step)
      .filter(
        (step) => !step.startsWith("super.compact.") && step !== "capability.controls",
      );
    expect(chain).toEqual([
      "supervisor.decision",
      "supervisor.decision",
      "planner.decision",
      "worker.decision",
      "worker.decision",
      "worker.decision",
      "worker.decision",
      "worker.decision",
      "planner.decision",
      "supervisor.decision",
      "reviewer.decision",
      "supervisor.decision",
      "supervisor.response",
    ]);
    expect(
      f.invoke.mock.calls
        .slice(0, 2)
        .map(([input]) => supervisorFormatName(input)),
    ).toEqual([
      "supervisor_fused_entry",
      "supervisor_fused_routing",
    ]);
    expect(
      f.calls
        .find(({ step }) => step === "reviewer.decision")!
        .messages.map(({ content }) => content)
        .join("\n"),
    ).toContain("report.txt");
  },
);

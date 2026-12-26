import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleOperationSupervisionNotice } from "../orchestration/role-calls/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { expectCompactedSupervisionReference } from "./support/compacted-supervision-assertions.js";
import { STAGED_FACT, supervisionStagedFixture } from "./support/supervision-staged-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

type CompactedEntry = {
  notice: RoleOperationSupervisionNotice;
  evidence: Parameters<typeof expectCompactedSupervisionReference>[1];
};

function notices(messages: readonly ChatMessage[]) {
  return messages.flatMap<CompactedEntry>(({ content }) => {
    if (!content.startsWith("{")) return [];
    try {
      const row = JSON.parse(content);
      return row.kind === "runtime_operation_supervision_evidence_v1" ? row.entries : [];
    } catch {
      return [];
    }
  });
}

const routes = [
  { policy: "execution-agent-v1", decision: "execution.decision" },
  { policy: "supervisor-worker-v1", decision: "worker.decision" },
] as const;

for (const { policy, decision } of routes) {
  test.each([
    { label: "other work after an intercepted repeat", cycle: ["A", "A", "A"], next: ["B", "C", "A"], origin: 3 },
    { label: "an alternating cycle whose most recent result is B", cycle: ["A", "B", "A", "B", "A", "B"], next: [], origin: 5 },
  ])(`${policy} preserves A's evidence for $label`, async ({ cycle, next, origin }) => {
    const f = supervisionStagedFixture(policy, { operationQueries: [...cycle, "A", ...next] });
    await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
    // Only the first attempt after the cycle is intercepted. Later work executes exactly once.
    expect(f.execute.mock.calls.map(([input]) => input.controls.query)).toEqual([...cycle, ...next]);
    const calls = f.calls.filter(({ step }) => step === decision);
    // EA starts with tool discovery. Both routes finish with a final decision.
    const steps = decision === "execution.decision" ? calls.slice(1) : calls;
    expect(steps).toHaveLength(cycle.length + 2 + next.length);
    const evidence = steps.map(({ messages }) => notices(messages));
    expect(evidence.map(entries => entries.map(entry => entry.notice.stage))).toEqual([
      ...cycle.map(() => []), ["warning"], ["intervention"], ...next.map(() => []),
    ]);
    const executionId = `capability-execution-${origin}`;
    const sourceRef = decision === "execution.decision" ? `tool-result:${executionId}` : executionId;
    for (const i of [cycle.length, cycle.length + 1]) {
      const [entry] = evidence[i]!;
      expect(entry).toMatchObject({
        originExecutionId: executionId,
        notice: { originExecutionId: executionId, priorOutcome: "succeeded", matchingOutcomeCount: 3 },
        evidence: { acceptedAction: { controls: { query: "A" } }, receipt: { executionId } },
      });
      expectCompactedSupervisionReference(steps[i]!.messages, entry.evidence, sourceRef);
    }
    expect(evidence[cycle.length]![0].notice.actionFingerprint)
      .toBe(evidence[cycle.length + 1]![0].notice.actionFingerprint);
  });
}

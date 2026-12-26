import { readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { expectCompactedSupervisionReference } from "./support/compacted-supervision-assertions.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { validateModelGatewayMessages } from "../../model-gateway/message-contract.js";
import { resultRefFor } from "../steps/execution-agent/result-range-source.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import {
  supervisionStagedFixture,
  STAGED_FACT,
} from "./support/supervision-staged-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("an explicit read after intervention still works and replaces the optional excerpt", async () => {
  const f = supervisionStagedFixture("execution-agent-v1", {
    registeredResult: "independent-summary", retainedBodyTokens: 1_800, readAtIntervention: true,
  });
  await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
  const decisions = f.calls.filter(({ step }) => step === "execution.decision").slice(-2);
  const lookups = decisions.map(({ messages }) => messages
    .filter(({ content }) => content.includes('"kind":"runtime_retained_result_lookup_v1"'))
    .map(({ content }) => JSON.parse(content)));
  expect(lookups.map(rows => rows.length)).toEqual([1, 1]);
  const [passive, requested] = lookups.flat();
  expect(passive.selection).toBeUndefined();
  expect(requested).toMatchObject({
    selection: { resultRef: passive.resultRef, field: "content", startLine: 0, endLine: 0 },
    status: "read", text: f.registeredOutput,
  });
  expect(f.execute).toHaveBeenCalledTimes(3);
});

test.each([1_800, 28_000, 32_000])(
  "EA offers the compacted original only at intervention and within the measured budget (%i tokens)",
  async (retainedBodyTokens) => {
    const f = supervisionStagedFixture("execution-agent-v1", {
      registeredResult: "aliased-summary",
      retainedBodyTokens,
    });
    await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(f.calls.filter(({ step }) => step === "context.compact")).toHaveLength(1);
    const lookup = '"kind":"runtime_retained_result_lookup_v1"';
    const attempts = f.counted.filter(({ messages }) =>
      messages.some(({ content }) => content.includes(lookup)));
    expect(attempts.length).toBeGreaterThan(0);
    expect(attempts.length).toBeLessThanOrEqual(4);
    for (const [probe, { step, messages }] of attempts.entries()) {
      expect(step).toBe("execution.decision");
      const index = messages.findIndex(({ content }) => content.includes(lookup));
      const { entries, binding } = JSON.parse(messages[index - 1]!.content);
      const executionId = "capability-execution-3";
      expect(entries[0]).toMatchObject({
        originExecutionId: executionId,
        notice: { stage: "intervention" },
        evidence: { kind: "compacted_capability_result_reference" },
      });
      const excerpt = JSON.parse(messages[index]!.content);
      expect(excerpt).toMatchObject({
        authority: "canonical_role_call_ledger", presenceEffect: "tool_evidence_only",
        status: "read", executionId, field: "content",
        startLine: 0, endLine: 0, totalLines: 1, truncated: probe > 0,
        resultRef: resultRefFor(f.request.requestId, { callId: binding.callId, executionId }),
      });
      if (probe === 0) expect(excerpt.text).toBe(f.registeredOutput);
      expect(excerpt.text.length).toBeGreaterThan(0);
      expect(f.registeredOutput.startsWith(excerpt.text)).toBe(true);
    }
    const sent = f.calls.filter(({ messages }) => messages.some(({ content }) => content.includes(lookup)));
    expect(sent).toHaveLength(retainedBodyTokens === 1_800 ? 1 : 0);
    if (sent.length) {
      expect(attempts).toHaveLength(1);
      expect(attempts).toContainEqual(sent[0]);
      validateModelGatewayMessages(sent[0]!.messages);
    }
  },
);

test("EA sends a measured prefix of a compacted result when the full excerpt would consume the next step's reserve", async () => {
  const lines = Array.from({ length: 180 }, (_, i) => `source line ${i} — details`);
  const registeredOutput = lines.join("\r\n");
  const measured = (chars: number) => 22_475 + Math.ceil((25_632 - 22_475) * chars / registeredOutput.length);
  const f = supervisionStagedFixture("execution-agent-v1", {
    registeredResult: "independent-summary", registeredOutput,
    retainedBodyTokens: measured, reserves: { outputReserveTokens: 4_096, safetyReserveTokens: 1_200 },
  });
  await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
  expect(f.execute).toHaveBeenCalledTimes(3);
  expect(f.calls.filter(({ step }) => step === "execution.decision")).toHaveLength(6);
  expect(f.calls.filter(({ step }) => step === "context.compact")).toHaveLength(1);
  expect(f.calls.filter(({ step }) => step === "execution.response")).toHaveLength(1);
  const lookup = '"kind":"runtime_retained_result_lookup_v1"';
  const attempts = f.counted.filter(({ messages }) => messages.some(({ content }) => content.includes(lookup)));
  expect(attempts.length).toBeGreaterThan(1);
  expect(attempts.length).toBeLessThanOrEqual(4);
  const full = attempts[0]!.messages.find(({ content }) => content.includes(lookup))!;
  expect(JSON.parse(full.content)).toMatchObject({ text: registeredOutput, truncated: false });
  const sent = f.calls.filter(({ messages }) => messages.some(({ content }) => content.includes(lookup)));
  expect(sent).toHaveLength(1);
  expect(attempts).toContainEqual(sent[0]);
  const { messages, step } = sent[0]!;
  expect(step).toBe("execution.decision");
  validateModelGatewayMessages(messages);
  const index = messages.findIndex(({ content }) => content.includes(lookup));
  const { binding, entries } = JSON.parse(messages[index - 1]!.content);
  const executionId = "capability-execution-3";
  expect(entries[0]).toMatchObject({ originExecutionId: executionId, notice: { stage: "intervention" } });
  const excerpt = JSON.parse(messages[index]!.content);
  expect(excerpt.text.length).toBeGreaterThan(0);
  expect(registeredOutput.startsWith(excerpt.text)).toBe(true);
  expect(excerpt.text.endsWith("\r")).toBe(false);
  expect(excerpt).toMatchObject({
    resultRef: resultRefFor(f.request.requestId, { callId: binding.callId, executionId }),
    authority: "canonical_role_call_ledger", presenceEffect: "tool_evidence_only",
    status: "read", executionId, field: "content", truncated: true, totalLines: lines.length,
    startLine: 0, endLine: excerpt.text.replace(/\r\n$/, "").split("\r\n").length - 1,
  });
  expect(excerpt.selection).toBeUndefined();
  const tokens = measured(excerpt.text.length);
  expect(tokens).toBeLessThanOrEqual(26_704 - 2_048);
  const snapshot = f.events.filter(({ name, data }) =>
    name === "context.window.snapshot" && data?.modelStep === step).at(-1);
  expect(snapshot?.data).toMatchObject({
    measurement: "actual", availableInputTokens: 26_704, measuredInputTokens: tokens, admissionOutcome: "accepted",
  });
});

test.each([undefined, "aliased-summary", "independent-summary"] as const)(
  "S01/S02/S09/S10: EA warning, repeated intervention and response reuse the same verified source digest (%s)",
  async (registeredResult) => {
    const f = supervisionStagedFixture("execution-agent-v1", {
      registeredResult,
    });
    await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
    expect(f.execute).toHaveBeenCalledTimes(3);
    const compactCalls = f.calls.filter(
      ({ step }) => step === "context.compact",
    );
    expect(compactCalls.map(call => readCompactionEnvelope(call.messages).newSources?.map(source => source.sourceRef))).toEqual([
      ["tool-result:capability-execution-1", "tool-result:capability-execution-2", "tool-result:capability-execution-3"],
    ]);
    // Protected notices never enter the compactor, even when their native results do.
    expect(JSON.stringify(compactCalls)).not.toContain(
      "runtime_operation_supervision_evidence_v1",
    );
    const notices: string[] = [];
    for (const call of f.calls) {
      validateModelGatewayMessages(call.messages);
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
      if (!capsule) continue;
      notices.push(`${call.step}:${capsule.entries[0].notice.stage}`);
      expect(
        call.messages.filter(
          ({ role, content }) =>
            role === "user" && content === f.request.prompt,
        ),
      ).toHaveLength(1);
      expect(
        call.messages.some(
          ({ content }) =>
            content === "Earlier research: inspect sources first.",
        ),
      ).toBe(true);
      if (call.step === "execution.decision")
        expect(
          call.messages.some(({ content }) =>
            content.includes("2026-10-02 21:00:00 GMT+03:00"),
          ),
        ).toBe(true);
      expect(capsule.entries[0].evidence).toMatchObject({
        kind: "compacted_capability_result_reference",
        acceptedAction: {
          executionId: "capability-execution-3",
          controls: { query: "same-observation" },
        },
        receipt: { executionId: "capability-execution-3" },
      });
      expectCompactedSupervisionReference(
        call.messages,
        capsule.entries[0].evidence,
        "tool-result:capability-execution-3",
        registeredResult && call.step === "execution.decision" ? "#3" : STAGED_FACT,
      );
      if (registeredResult) {
        expect(JSON.stringify(call.messages)).not.toContain(f.registeredOutput);
        const stored = f.request.contextCompactionStore!.materializeSource(
          capsule.entries[0].evidence.sourceRef,
          capsule.entries[0].evidence.sourceFingerprint,
        );
        expect(stored!.content.split(f.registeredOutput)).toHaveLength(2);
      }
      if (registeredResult === "independent-summary")
        expect(capsule.entries[0].evidence.receipt.assessment).toEqual({ content: STAGED_FACT });
      expect(call.messages.filter(({ role }) => role === "tool")).toHaveLength(
        0,
      );
      expect(
        f.counted.some(
          (measured) =>
            measured.step === call.step &&
            JSON.stringify(measured.messages) === JSON.stringify(call.messages),
        ),
      ).toBe(true);
    }
    expect(notices).toEqual([
      "execution.decision:warning",
      "execution.decision:intervention",
      "execution.response:intervention",
    ]);
    expect(
      f.calls.filter(({ step }) => step === "capability.controls"),
    ).toEqual([]);
  },
);

test("S09: an oversized protected exact original cannot commit a candidate or dispatch the decision", async () => {
  const f = supervisionStagedFixture("execution-agent-v1", { oversized: true });
  await expect(f.run()).rejects.toThrow(/context_compaction/);
  expect(f.execute).toHaveBeenCalledTimes(3);
  expect(
    f.calls.filter(({ step }) => step === "execution.decision"),
  ).toHaveLength(4);
  expect(
    f.request.contextCompactionStore!.get(
      "role:supervisor:call-1:continuation",
    ),
  ).toBeUndefined();
  expect(
    f.calls.filter(({ step }) => step === "execution.response"),
  ).toHaveLength(0);
});

test("S09: estimator-only admission counts the protected exact original after compaction", async () => {
  const f = supervisionStagedFixture("execution-agent-v1", { estimated: true });
  await expect(f.run()).resolves.toMatchObject({ output: STAGED_FACT });
  expect(f.execute).toHaveBeenCalledTimes(3);
  expect(f.calls.some(({ step }) => step === "context.compact")).toBe(true);
  const projected = f.calls
    .filter(({ step }) => step === "execution.decision")
    .at(-1)!;
  expect(JSON.stringify(projected.messages)).toContain("embedded_exact_result");
  const snapshot = f.events
    .filter(
      ({ name, data }) =>
        name === "context.window.snapshot" &&
        data?.modelStep === "execution.decision",
    )
    .at(-1)!;
  expect(snapshot.data).toMatchObject({
    measurement: "estimated",
    admissionOutcome: "accepted",
  });
  expect(Number(snapshot.data?.estimatedInputTokens)).toBeLessThan(22400);
});

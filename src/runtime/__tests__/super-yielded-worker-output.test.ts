import { afterEach, beforeEach, expect, test } from "vitest";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import {
  bindRequestToolResultsMessage, isRequestToolResultsMessageBoundToView,
} from "../context/request-tool-results-message-binding.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { buildCompletedSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { applySteeringFixtureCommand as apply, createSuperWorkerSteeringFixture } from "./support/super-worker-steering-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

type Sample = { stdout: string; stderr?: string; content?: string; assessment?: string; failed?: boolean };

async function fixture(...samples: Sample[]) {
  const { ledger, callerCall } = await createSuperWorkerSteeringFixture();
  await apply(ledger, {
    authority: "active_role", type: "open_child", callerCallId: callerCall.callId,
    roleId: "worker", objective: "Collect readings.", workerSteeringVersion: 0,
  });
  const worker = ledger.current().state.calls.at(-1)!;
  for (const { stdout, stderr, content = "Reading recorded.", assessment, failed } of samples) {
    const { effect } = await apply(ledger, {
      authority: "active_role", type: "begin_capability_execution", callId: worker.callId,
      invocationAttempt: ledger.current().state.calls.at(-1)!.activationCount, capabilityId: "fixture.observe",
      declaredEffect: "observation", intent: "Read one sample.", controlsJson: '{"query":"private_query"}',
    });
    if (effect.type !== "capability_execution_begun") throw new Error("missing execution");
    await apply(ledger, {
      authority: "runtime", type: "settle_capability_execution", callId: worker.callId,
      executionId: effect.executionId, outcome: failed ? "failed" : "succeeded",
      ...(assessment ? { summary: assessment } : {}),
      exactResult: {
        kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: {
          tool: "meter", ok: !failed, content, stdout, ...(stderr ? { stderr } : {}),
          ...(failed ? { error: "Meter failed." } : {}), data: { hidden: "private_data" },
          change: { content: "private_change" },
        },
      },
    });
  }
  await apply(ledger, {
    authority: "runtime", type: "return_child", callerCallId: callerCall.callId,
    childCallId: worker.callId, outcome: "yielded", steeringVersion: 1,
    summary: "Control returned after an accepted user update.",
  });
  const head = ledger.current();
  const caller = head.state.calls.find(row => row.callId === callerCall.callId)!;
  const view = projectRequestToolResults({ ledger, head, callId: caller.callId, modelStep: "supervisor.decision" });
  const message = buildRequestToolResultsMessage(view);
  const child = buildCompletedSupervisorChildContinuationParts(head).at(-1)!;
  const render = createSuperResultHandoffProjection(head, caller, undefined, () => undefined).projectProviderMessages;
  return { head, view, message, child, render };
}

test("only separate output streams are visible alongside their original receipts, without changing stored evidence", async () => {
  const { head, view, message, child, render } = await fixture(
    { stdout: "first\n" },
    { stdout: "private_output", assessment: "Reviewed separately." },
    { stdout: "existing\n", content: "existing\n" },
    { stdout: "partial", stderr: "low signal", failed: true },
  );
  const snapshot = JSON.stringify(head);
  for (const continuation of [child.messages, child.compactMessages!]) {
    const result = render([message, ...continuation]);
    expect(isRequestToolResultsMessageBoundToView(result[0]!, view)).toBe(true);
    const rows = JSON.parse(result[0]!.content).results;
    expect(rows).toEqual([
      { ...view.results[0], stdout: "first\n" },
      view.results[1], view.results[2],
      { ...view.results[3], stdout: "partial", stderr: "low signal" },
    ]);
    expect(rows[3].outcome).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("private_");
    expect(render(result)).toEqual(result);
  }
  expect(JSON.stringify(head)).toBe(snapshot);
  expect(message.content).not.toContain("first");
});

test("a missing, compacted or mismatched side of the handoff cannot recover output", async () => {
  const { view, message, child, render } = await fixture({ stdout: "restricted" });
  const original = child.messages.at(-1)!;
  if (original.role !== "user") throw new Error("expected child result");
  const altered = (patch: Record<string, unknown>) => ({
    ...original, content: JSON.stringify({ ...JSON.parse(original.content), ...patch }),
  });
  const packet = JSON.parse(message.content);
  const replace = (results: unknown[]) => bindRequestToolResultsMessage(view, JSON.stringify({ ...packet, results }));
  for (const messages of [
    [message], [original], [{ ...message }, original],
    [buildRequestToolResultsMessage({ ...view, sourceRevision: view.sourceRevision - 1 }), original],
    [buildRequestToolResultsMessage({ ...view, scope: { kind: "call", callId: "call-2" } }), original],
    [message, altered({ workLineage: undefined })], [message, altered({ steeringVersion: 2 })],
    [message, altered({ childCallId: "call-3" })], [message, altered({ summaryProjection: "digest" })],
    [replace([]), original], [replace([{ ...view.results[0], summary: "digest" }]), original],
    [replace([{ ...view.results[0], summaryProjection: "superseded_target_evidence" }]), original],
  ]) expect(JSON.stringify(render(messages))).not.toContain("restricted");
});

test("output shares a bounded budget, keeping the newest reading and marking omissions without splitting Unicode", async () => {
  const latest = "z".repeat(3_990);
  const { message, child, render } = await fixture({ stdout: "123456789🌊tail" }, { stdout: latest });
  const { results } = JSON.parse(render([message, ...child.messages])[0]!.content);
  expect(results).toMatchObject([{ stdout: "123456789", stdoutOmittedCharacters: 6 }, { stdout: latest }]);
});

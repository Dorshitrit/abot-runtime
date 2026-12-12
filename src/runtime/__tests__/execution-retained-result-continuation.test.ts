import { expect, test } from "vitest";
import { createRetainedResultFixture } from "./support/retained-result-fixture.js";
import { runExecutionAgentResponse } from "../steps/execution-agent/response-run.js";
import { buildExecutionAgentResponseInput } from "../steps/execution-agent/response-input.js";
import { buildExecutionCapabilityResultSource, createExecutionResultSourceInputProjection } from "../steps/execution-agent/capability-result-context.js";
import { resolveExecutionResultBudget } from "../steps/execution-agent/capability-result-budget.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";

const diagnostic = "diagnosis at the end of the retained stream";
const manifestKind = "runtime_retained_result_ranges_v1";
const lookupKind = "runtime_retained_result_lookup_v1";

async function settledFixture(clipped: boolean) {
  const f = await createRetainedResultFixture({ ok: false, error: "failed", output: "Receipt.",
    stdout: clipped ? "row of saved text\n".repeat(2_500) : "x", stderr: diagnostic });
  const options = { head: f.head, call: f.call, steeringSnapshot: f.steering.snapshot(),
    allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false };
  return { f, options };
}

test("a direct line selection reaches the next decision and the response without another execution", async () => {
  const { f, options } = await settledFixture(true);
  const before = buildExecutionAgentInput(f.request, options);
  const manifest = runtimeCapsule(before.messages, manifestKind);
  const [source] = manifest?.sources as { resultRef: string }[];
  expect(before.contract.allowResultRange).toBe(true);
  expect(JSON.stringify(before.messages)).not.toContain(diagnostic);
  const select = { action: "read_result_lines", resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 0 };
  f.invoke.mockImplementationOnce(async () => ({ text: JSON.stringify({ decision: select }), meta: {} }));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "read", text: diagnostic, startLine: 0, endLine: 0 });
    return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const lookup = runtimeCapsule(messages, lookupKind);
    expect(lookup).toMatchObject({ text: diagnostic, field: "stderr" });
    expect(runtimeCapsule(messages, manifestKind)).toBeUndefined();
    return { text: String(lookup!.text), meta: {} };
  });
  expect(await runExecutionAgentResponse(f.request, options)).toBe(diagnostic);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(1);
  expect(f.ledger.current().revision).toBe(options.head.revision);
  const newSteering = { ...options, steeringSnapshot: { version: 1, updates: [] } };
  expect(runtimeCapsule(buildExecutionAgentResponseInput(f.request, newSteering).messages, lookupKind)).toBeUndefined();
});

test("a field omitted in full remains distinguishable from an empty stream in the compactor input", async () => {
  const { f, options } = await settledFixture(true);
  const source = buildExecutionCapabilityResultSource(f.head, f.head.state.capabilityExecutions[0]!);
  const project = createExecutionResultSourceInputProjection(f.head, options.call.callId, resolveExecutionResultBudget(f.request));
  const view = JSON.parse(JSON.parse(project(source).content).content).result;
  expect(view.adapterResult.result.stderr).toBe("");
  expect(view.presentation.clippedFields).toContainEqual({ field: "stderr", shown: 0, total: diagnostic.length });
  expect(JSON.parse(JSON.parse(source.content).content).result.adapterResult.result.stderr).toBe(diagnostic);
});

test("ordinary tool evidence carries neither a saved range offer nor selected findings", async () => {
  const { f, options } = await settledFixture(false);
  const input = buildExecutionAgentInput(f.request, options);
  expect(input.contract.allowResultRange).toBeUndefined();
  expect(runtimeCapsule(input.messages, manifestKind)).toBeUndefined();
  expect(runtimeCapsule(input.messages, lookupKind)).toBeUndefined();
  expect(JSON.stringify(input.messages)).toContain(diagnostic);
});

test("failed lookups leave prior successful findings available within the active ledger", async () => {
  const { f, options } = await settledFixture(true);
  const [source] = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!.sources as { resultRef: string }[];
  const version = options.steeringSnapshot.version;
  function select(line: number) {
    selectRetainedResultView(f.request, f.call, version, { action: "read_result_lines",
      resultRef: source!.resultRef, field: "stdout", startLine: line, endLine: line }, f.head);
  }
  select(0);
  select(1);
  select(1);
  select(999_999);
  const lookup = (consumer: "decision" | "response") => projectLookupEvidence(f.request, f.head, f.call, version, consumer);
  expect(JSON.parse(lookup("decision").latest!.content).status).toBe("invalid_range");
  const writer = lookup("response");
  expect(JSON.parse(writer.latest!.content)).toMatchObject({ status: "read", startLine: 1 });
  expect(writer.earlier.map(message => JSON.parse(message.content).startLine)).toEqual([0]);
  expect(writer.preferredRefs).toEqual([source!.resultRef]);
  const missing = { ...f.head, state: { ...f.head.state, capabilityExecutions: [] } };
  for (const evidence of [
    projectLookupEvidence(f.request, missing, f.call, version, "response"),
    projectLookupEvidence(f.request, f.head, { ...f.call, activationCount: f.call.activationCount + 1 }, version, "response"),
    projectLookupEvidence(f.request, f.head, f.call, version + 1, "response"),
  ]) expect(evidence).toEqual({ latest: undefined, earlier: [], preferredRefs: [] });
});

test("bounds the number of successful selections while retaining the newest line", async () => {
  const { f, options } = await settledFixture(true);
  const [source] = runtimeCapsule(buildExecutionAgentInput(f.request, options).messages, manifestKind)!.sources as { resultRef: string }[];
  for (let line = 0; line < 100; line++) {
    selectRetainedResultView(f.request, f.call, options.steeringSnapshot.version, {
      action: "read_result_lines", resultRef: source!.resultRef, field: "stdout", startLine: line, endLine: line,
    }, f.head);
  }
  const findings = projectLookupEvidence(f.request, f.head, f.call, options.steeringSnapshot.version, "response");
  expect(findings.earlier).toHaveLength(95);
  expect(JSON.parse(findings.earlier.at(-1)!.content).startLine).toBe(4);
  expect(JSON.parse(findings.latest!.content).startLine).toBe(99);
});

test("a stale reference returns an explicit status and repeating the same read ends further lookups for this activation", async () => {
  const { f, options } = await settledFixture(true);
  const select = { action: "read_result_lines", resultRef: "expired-result", field: "stderr", startLine: 0, endLine: 0 };
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  f.invoke.mockResolvedValueOnce(reply(select));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "unavailable" });
    expect(JSON.stringify(messages)).not.toContain(diagnostic);
    return reply(select);
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(runtimeCapsule(messages, manifestKind)).toBeUndefined();
    expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "unavailable" });
    return reply({ action: "respond" });
  });
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(1);
});

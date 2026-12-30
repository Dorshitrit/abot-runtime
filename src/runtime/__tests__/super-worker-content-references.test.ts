import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { bindRequestToolResultsMessage } from "../context/request-tool-results-message-binding.js";
import { createPolicyModelStepCompactionController } from "../context/super-compaction/routing.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { withSuperFileWriteEvidence } from "../context/super-file-write-evidence.js";
import { projectBoundWorkerContent } from "../context/super-worker-content-references.js";
import { createModelContextAssessment } from "../model/model-context-assessment.js";
import { resolveModelContextAdmission } from "../model/model-context-budget.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { buildCompletedSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { completedWorkerReportFixture } from "./support/dependency-result-compaction-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const body = "Observation " + "מדידה מדויקת ".repeat(40).trimEnd();

async function fixture(content = body, summary = content, retainWorkerReportBinding = true) {
  const { ledger, request, requestId, policy } = await completedWorkerReportFixture({
    content, summary, retainWorkerReportBinding,
  });
  const head = ledger.current();
  const call = head.state.calls[0]!;
  const modelStep = "supervisor.decision";
  const view = projectRequestToolResults({ ledger, head, callId: call.callId, modelStep });
  const source = buildRequestToolResultsMessage(view);
  const parts = buildCompletedSupervisorChildContinuationParts(head).at(-1)!;
  const controller = createPolicyModelStepCompactionController(request, {
    call: { ...call, objective: request.prompt }, sourceRevision: head.revision,
    supervisorReportHead: head, callerToolResults: view, consumer: modelStep,
    allowedConsumers: [modelStep, "supervisor.response"],
  }, policy.authority);
  const input = [source, ...parts.messages];
  const render = (messages: ChatMessage[]) => [...controller.projectProviderMessages!(messages)];
  const original = render(input);
  const project = (messages: ChatMessage[]) => projectBoundWorkerContent(messages, requestId);
  return { head, source, view, parts, request, requestId, controller, input, render, original, project };
}

async function writeFixture(content = body) {
  const f = await fixture(content);
  const toolResources = new RequestToolResources();
  toolResources.readFileWrites = async () => ({ paths: ["a.txt", "b.txt"], omitted: 1 });
  const controller = await withSuperFileWriteEvidence(f.controller, { requestId: f.requestId, toolResources },
    { head: f.head, callId: f.head.state.calls[0]!.callId, toolResults: f.view });
  const offer = (messages: ChatMessage[]) => controller.projectOptionalProviderContext!(messages)!;
  return { ...f, controller, offer };
}

test("admitted write paths keep the last full output and a reversible receipt reference", async () => {
  const f = await writeFixture();
  const snapshot = JSON.stringify(f.head);
  for (const child of [f.parts.messages, f.parts.compactMessages!]) {
    const original = f.render([f.source, ...child]);
    const offer = f.offer(original);
    for (const slots of [2, 1]) {
      const input = [...offer.render(slots)];
      const before = JSON.stringify(input);
      const output = f.project(input);
      expect(output.at(-1)).toBe(input.at(-1));
      const childRow = JSON.parse(output.at(-1)!.content);
      const observation = childRow.evidence.requestToolResults.results[0];
      const restored = JSON.parse(output[0]!.content);
      const receipt = restored.results[0];
      expect(receipt.summaryReference).toEqual({
        kind: "runtime_child_result", resultRef: childRow.resultRef, executionId: observation.executionId,
        field: "evidence.requestToolResults.results[].adapterResult.result.content",
      });
      expect(receipt).not.toHaveProperty("summary");
      expect(receipt.appliedFileWrites).toEqual({ paths: ["a.txt", "b.txt"].slice(0, slots), omitted: 3 - slots });
      expect(JSON.stringify(output).split(body)).toHaveLength(2);
      delete receipt.summaryReference;
      receipt.summary = observation.adapterResult.result.content;
      expect(restored).toEqual(JSON.parse(input[0]!.content));
      expect(JSON.stringify(input)).toBe(before);
      expect(f.project(output)).toEqual(output);
    }
    expect(f.project([...offer.render(0)])).toEqual(f.project(original));
  }
  expect(JSON.stringify(f.head)).toBe(snapshot);
});

test("absent, late, opaque or ambiguous write targets and forged receipts remain unshortened", async () => {
  const f = await writeFixture();
  const input = [...f.offer(f.original).render(1)];
  const receipt = input[0]!;
  const child = input.slice(1);
  const before = JSON.parse(f.source.content);
  const row = before.results[0];
  const enriched = (results: unknown[]) => {
    const changed = bindRequestToolResultsMessage(f.view, JSON.stringify({ ...before, results }));
    return [...f.offer([changed, ...child]).render(1)];
  };
  const foreign = await writeFixture();
  for (const candidate of [
    [receipt], [...child, receipt], [receipt, ...structuredClone(child)], [receipt, ...foreign.original.slice(1)],
    [...input, ...child], [...input, ...structuredClone(child)], [receipt, ...input],
    [bindRequestToolResultsMessage(f.view, receipt.content), ...child],
    enriched([row, row]), enriched([{ ...row, invocationAttempt: row.invocationAttempt + 1 }]),
    enriched([{ ...row, appliedFileWrites: { paths: ["fabricated"], omitted: 0 } }]),
  ]) expect(f.project(candidate)).toEqual(candidate);
  expect(projectBoundWorkerContent(input, "other-request")).toEqual(input);
});

test("a longer write reference never replaces the summary or removes the Worker content", async () => {
  const f = await writeFixture("x".repeat(130));
  const input = [...f.offer(f.original).render(1)];
  expect(f.project(input)).toEqual(input);
});

test.each([2, 1, 0])("count and delivery use the same reference direction with %i paths", async slots => {
  const f = await writeFixture();
  const counted = new Map<number, readonly ChatMessage[]>();
  const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async input => {
    const invocation = resolveModelInvocation(input);
    if (!Array.isArray(input.messages)) throw new Error("expected_message_list");
    const paths = JSON.parse(input.messages[0].content).results[0].appliedFileWrites?.paths.length ?? 0;
    counted.set(paths, input.messages);
    return { inputTokens: paths > slots ? 200_000 : 2_000, source: "provider_input_token_count",
      profileId: invocation.profile.id, provider: invocation.profile.provider, model: invocation.model,
      contextWindowTokens: invocation.profile.contextWindowTokens };
  };
  const request = deriveTestRequestExecutionScope(f.request, {
    modelGatewayClient: { ...f.request.modelGatewayClient, countInputTokens },
  });
  const modelStep = "supervisor.decision";
  const admission = resolveModelContextAdmission({ runnerConfig: request.runnerConfig,
    agentMode: request.agentMode, modelStep, modelPolicy: request.modelPolicy });
  const { assess, projectEnvelope } = createModelContextAssessment({
    request, params: { modelStep, contextCompaction: f.controller }, admission, assertCurrent() {},
  });
  const assessment = await assess(f.input);
  const delivered = projectEnvelope(f.input, assessment);
  expect(delivered).toBe(counted.get(slots));
  expect(JSON.stringify(delivered).includes("summaryReference")).toBe(slots > 0);
  expect(JSON.stringify(delivered).includes("contentReference")).toBe(slots === 0);
  expect(JSON.stringify(delivered).split(body)).toHaveLength(2);
});

test("a visible receipt replaces only its exact copy in both full and compact returns", async () => {
  const f = await fixture();
  const snapshot = JSON.stringify(f.head);
  for (const child of [f.parts.messages, f.parts.compactMessages!]) {
    const original = f.render([f.source, ...child]);
    const before = JSON.stringify(original);
    const projected = f.project(original);
    expect(before.split(body)).toHaveLength(3);
    expect(JSON.stringify(projected).split(body)).toHaveLength(2);
    expect(projected[0]).toBe(f.source);
    const restored = JSON.parse(projected.at(-1)!.content);
    const result = restored.evidence.requestToolResults.results[0].adapterResult.result;
    const receipt = JSON.parse(f.source.content).results[0];
    expect(result.contentReference).toEqual({
      kind: "runtime_request_tool_results_v1", executionId: receipt.executionId, field: "results[].summary",
    });
    expect(result).not.toHaveProperty("content");
    delete result.contentReference;
    result.content = receipt.summary;
    expect(restored).toEqual(JSON.parse(original.at(-1)!.content));
    expect(projected.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(JSON.stringify(original)).toBe(before);
    expect(JSON.stringify(f.head)).toBe(snapshot);
  }
});

test.each(["current_worker", "previous_worker"])("a second %s packet cannot supply an ambiguous address", async source => {
  const f = await fixture();
  const packet = JSON.parse(f.source.content);
  const receipt = packet.results[0];
  const extra = (executionId: string): ChatMessage => ({
    role: "user", content: JSON.stringify({ ...packet, source,
      results: [{ ...receipt, executionId, summary: "A different observation." }] }),
  });
  const ambiguous = [...f.original, extra(receipt.executionId)];
  expect(f.project(ambiguous)).toEqual(ambiguous);
  const unrelated = extra("another-execution");
  expect(f.project([...f.original, unrelated])).toEqual([...f.project(f.original), unrelated]);
  expect(JSON.stringify(f.project([...f.original, unrelated]))).toContain("contentReference");
});

test("opaque, missing, duplicate, later and foreign sources cannot authorize removal", async () => {
  const { source, original, project, view } = await fixture();
  const child = original.slice(1);
  const other = buildRequestToolResultsMessage({ ...view });
  const packet = JSON.parse(source.content);
  const row = packet.results[0];
  const withRows = (...results: unknown[]) => bindRequestToolResultsMessage(view, JSON.stringify({ ...packet, results }));
  for (const candidate of [
    child, [source, ...original], [...child, source], [other, ...child],
    [{ ...source }, ...child], [source, ...structuredClone(child)],
    [withRows(), ...child], [withRows(row, row), ...child],
    [withRows({ ...row, invocationAttempt: row.invocationAttempt + 1 }), ...child],
    [withRows({ ...row, summary: body + "!" }), ...child],
    [withRows({ ...row, summaryProjection: "superseded_target_evidence" }), ...child],
    [withRows({ ...row, appliedFileWrites: [{ path: "extra" }] }), ...child],
  ]) expect(project(candidate)).toEqual(candidate);
  expect(projectBoundWorkerContent(original, "other-request")).toEqual(original);
});

test.each([
  ["receipt trimmed by one space", body + " ", body + " ", true],
  ["short text", "done", "done", true],
  ["distinct summary", body, body.slice(0, -1) + "!", true],
  ["unbound worker report", body, body, false],
] as const)("preserves %s", async (_name, content, summary, bound) => {
  const { original, project } = await fixture(content, summary, bound);
  expect(project(original)).toEqual(original);
  expect(JSON.stringify(original)).toContain(content);
});

test.each([true, false])("count and delivery agree when the receipt fits = %s", async fits => {
  const f = await fixture();
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async input => {
    const invocation = resolveModelInvocation(input);
    if (!Array.isArray(input.messages)) throw new Error("expected_message_list");
    const refused = !fits && input.messages.includes(f.source);
    return { inputTokens: refused ? 200_000 : 2_000, source: "provider_input_token_count",
      profileId: invocation.profile.id, provider: invocation.profile.provider, model: invocation.model,
      contextWindowTokens: invocation.profile.contextWindowTokens };
  });
  const request = deriveTestRequestExecutionScope(f.request, {
    modelGatewayClient: { ...f.request.modelGatewayClient, countInputTokens },
  });
  const modelStep = "supervisor.decision";
  const admission = resolveModelContextAdmission({ runnerConfig: request.runnerConfig,
    agentMode: request.agentMode, modelStep, modelPolicy: request.modelPolicy });
  const contextCompaction = {
    ...f.controller,
    projectOptionalProviderContext(messages: readonly ChatMessage[]) {
      return { rowCount: 1, render: (rows: number) => rows ? messages : messages.slice(1) };
    },
  };
  const { assess, projectEnvelope } = createModelContextAssessment({
    request, params: { modelStep, contextCompaction }, admission, assertCurrent() {},
  });
  const assessment = await assess(f.input);
  const delivered = projectEnvelope(f.input, assessment);
  expect(countInputTokens).toHaveBeenCalledTimes(fits ? 1 : 2);
  expect(JSON.stringify(countInputTokens.mock.calls[0]![0].messages)).toContain("contentReference");
  expect(delivered).toBe(countInputTokens.mock.calls.at(-1)![0].messages);
  expect(delivered.includes(f.source)).toBe(fits);
  expect(JSON.stringify(delivered).includes("contentReference")).toBe(fits);
  expect(JSON.stringify(delivered).split(body)).toHaveLength(2);
});

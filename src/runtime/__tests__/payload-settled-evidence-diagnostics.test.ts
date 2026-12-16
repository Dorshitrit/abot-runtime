import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import type { WorkerSettledCapabilityResult } from "../orchestration/worker-capabilities/contracts.js";
import { createRequestWorkerCapabilityPayloadAuthor } from "../request/worker-capability-payload.js";
import { createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

vi.mock("../observability/log-rotation.js", () => ({
  appendTraceLineWithRotation: vi.fn(async () => {}),
}));

beforeEach(() => {
  vi.stubEnv("LLM_RUNTIME_TRACE", "1");
  configureDebugLogger({ enabled: true });
});
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function settledResult(
  index: number,
  content: string,
  adapterBody: string,
  target: string,
): WorkerSettledCapabilityResult {
  return Object.freeze({
    executionId: `capability-execution-${index}`,
    callId: "call-1",
    invocationAttempt: index,
    capabilityId: "example.observe",
    declaredEffect: "observation",
    outcome: "succeeded",
    observedEffect: "observation",
    ...(content ? { assessment: { summary: `Observation ${index} completed.`, content } } : {}),
    references: [{ kind: "tool_target" as const, target }],
    adapterResult: {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: true,
      payload: { nested: { body: adapterBody } },
    } as const,
  });
}

const adapterBody = "ADAPTER_BODY";
const targetBody = "TARGET_BODY";
const artifactBody = "ARTIFACT_BODY";
const independentBody = "UNREPRESENTED_BODY";
const targetPath = "sandbox/current.txt";
const artifactPath = "sandbox/related.txt";
const registeredOutput = "Observed by a registered tool.";

function registeredResult(
  index: number,
  target: string,
  content: string,
  summary?: string,
  change?: string,
): WorkerSettledCapabilityResult {
  return Object.freeze({
    ...settledResult(index, "", "", target),
    adapterResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: {
        ok: true, tool: "example", content, producedNewInformation: true,
        ...(summary ? { summary } : {}),
        ...(change ? { change: { content: change } } : {}),
      },
    } as const,
  });
}

const source = Object.freeze([
  settledResult(1, "", adapterBody, "sandbox/observed.txt"),
  registeredResult(2, targetPath, targetBody),
  registeredResult(3, artifactPath, "", undefined, artifactBody),
  settledResult(4, independentBody, "INDEPENDENT_RECEIPT", "sandbox/independent.txt"),
  registeredResult(5, "sandbox/observed.txt", registeredOutput),
  registeredResult(6, "sandbox/observed.txt", registeredOutput, "Separate finding."),
]);

const scenarios = [
  { contextScope: "standard", retainedReferences: [targetBody, artifactBody, independentBody, registeredOutput, registeredOutput],
    deduplicatedCount: 0, deduplicatedChars: 0 },
  { contextScope: "target_only", retainedReferences: [],
    deduplicatedCount: 0, deduplicatedChars: 0 },
  { contextScope: "target_with_artifacts", retainedReferences: [independentBody, registeredOutput, registeredOutput],
    deduplicatedCount: 2,
    deduplicatedChars: targetBody.length + artifactBody.length },
] as const;

test.each(scenarios)("reports the final request payload representation for $contextScope", async (scenario) => {
  const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
  const fixture = await createControlsEvidenceFixture();
  const request = deriveTestRequestExecutionScope(fixture.request, {
    runnerConfig: {
      ...fixture.request.runnerConfig,
      steps: { ...fixture.request.runnerConfig.steps, "tool_payload.raw": { timeoutMs: 20_000 } },
    },
    modelPolicy: {
      ...fixture.request.modelPolicy!,
      defaults: { profileId: "test", steps: { "tool_payload.raw": "toolPayload.raw" } },
    },
  });
  const sourceBytes = JSON.stringify(source);
  let observed: readonly WorkerSettledCapabilityResult[] | undefined;
  fixture.invoke.mockImplementation(async (input) => {
    expect(input.modelStep).toBe("tool_payload.raw");
    const prefix = "Canonical runtime context:\n";
    const message = (input.messages as readonly ChatMessage[])
      .find(({ content }) => content.startsWith(prefix));
    expect(message).toBeDefined();
    const canonical = JSON.parse(message!.content.slice(prefix.length));
    expect(canonical.contextScope).toBe(scenario.contextScope);
    observed = canonical.settledCapabilityResults;
    const bodies = observed!.flatMap(({ assessment, adapterResult }) => {
      const primary = adapterResult.kind === "registered_tool_execution_result_v1" ? adapterResult.result : undefined;
      return [assessment?.content, primary?.content, primary?.change?.content].filter(Boolean);
    });
    expect(bodies).toEqual(scenario.retainedReferences);
    if (scenario.contextScope === "target_only") {
      expect(observed).toEqual([]);
    } else {
      expect(observed![0]).toEqual(source[0]);
      expect(observed!.map(({ executionId }) => executionId)).toEqual(source.map(row => row.executionId));
      expect(observed!.slice(3)).toEqual(source.slice(3));
      expect(observed![4]).not.toHaveProperty("summary");
      expect(observed![4]).not.toHaveProperty("assessment");
      expect(observed![5]).toHaveProperty("adapterResult.result.summary", "Separate finding.");
    }
    if (scenario.contextScope === "target_with_artifacts") {
      expect(observed![1]).toHaveProperty("adapterResult.result.contentRef", "runtime_payload_target_content_v1");
      expect(observed![2]).toHaveProperty("adapterResult.result.change.contentRef", "runtime_payload_related_artifact_content_v1:1");
    }
    return { text: "complete payload", meta: {} };
  });
  const author = createRequestWorkerCapabilityPayloadAuthor(request, ["root"]);
  await expect(author.author({
    call: {
      callId: "call-1", parentCallId: null, roleId: "supervisor", depth: 0,
      objective: null, dependencyResultRefs: [], status: "active",
      childCallIds: [], activationCount: 7, resultRef: null,
    },
    executionId: "capability-execution-7",
    descriptor: {
      capabilityId: "example.write", summary: "Write the accepted output.", effect: "mutation",
      requiresPayloadAuthoringObjective: true,
      controls: { type: "object", additionalProperties: false, properties: {}, required: [] },
    },
    authoringObjective: "Author the accepted output using the observed facts.",
    controls: {},
    requestSteering: { kind: "request_steering_v1", version: 0, updates: [] },
    settledCapabilityResults: source,
    contextScope: scenario.contextScope,
    stage: { index: 1, count: 1, outputParam: "body" },
    targetContext: { targetParam: "path", targetPath, presentation: "full", content: targetBody },
    ...(scenario.contextScope === "target_with_artifacts" ? {
      relatedArtifactContexts: [{ sourceExecutionId: source[2]!.executionId,
        targetPath: artifactPath, presentation: "full", content: artifactBody }],
    } : {}),
    contract: { instructions: "Return the accepted output body.", minBytes: 1, maxBytes: 128 },
  })).resolves.toEqual({ status: "authored", body: "complete payload" });
  expect(fixture.invoke).toHaveBeenCalledOnce();
  expect(JSON.stringify(source)).toBe(sourceBytes);
  expect(observed).toBeDefined();

  const included = observed!;
  const sourceReferences = [targetBody, artifactBody, independentBody, registeredOutput, registeredOutput];
  const sourceChars = sourceReferences.join("").length;
  const includedChars = scenario.retainedReferences.join("").length;
  const summaries = ["Observation 4 completed.", "Separate finding."];
  const sourceSummaryChars = summaries.join("").length;
  const includedSummaries = included.length ? summaries : [];
  const includedSummaryChars = includedSummaries.join("").length;
  const projectionLogs = consoleLog.mock.calls
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    .filter(({ scope, event, requestId }) => scope === "runtime.worker_capability_payload_context"
      && event === "projected" && requestId === request.requestId);
  expect(projectionLogs).toEqual([expect.objectContaining({
    contextScope: scenario.contextScope,
    sourceResultCount: source.length,
    includedResultCount: included.length,
    omittedResultCount: source.length - included.length,
    sourceSummaryCount: summaries.length,
    includedSummaryCount: includedSummaries.length,
    omittedSummaryCount: summaries.length - includedSummaries.length,
    sourceSummaryChars,
    includedSummaryChars,
    omittedSummaryChars: sourceSummaryChars - includedSummaryChars,
    sourceContentCount: sourceReferences.length,
    includedContentCount: scenario.retainedReferences.length,
    omittedContentCount: sourceReferences.length - scenario.retainedReferences.length,
    sourceContentChars: sourceChars,
    includedContentChars: includedChars,
    omittedContentChars: sourceChars - includedChars,
    deduplicatedContentCount: scenario.deduplicatedCount,
    deduplicatedContentChars: scenario.deduplicatedChars,
  })]);
});

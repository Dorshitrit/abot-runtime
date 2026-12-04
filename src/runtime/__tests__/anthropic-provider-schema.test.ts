import { describe, expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/policy/invocation-policy.js";
import { buildAnthropicMessagesPayload, resolveAnthropicToolOutputName } from "../../model-gateway/providers/anthropic/payload.js";
import { projectAnthropicFormat } from "../../model-gateway/structured-output/projection.js";
import type { ModelGatewayJsonSchemaFormat, ModelGatewayRequest } from "../../model-gateway/types.js";
import { createSemanticCompactionFormat } from "../context/semantic-compaction/format.js";
import { createSessionMemoryCompactionFormat } from "../context/session-memory/compaction/format.js";
import { SUPER_WHOLE_SOURCE_FORMAT } from "../context/super-compaction/whole-source-format.js";
import { createRootAuthoredResponseFormat } from "../orchestration/final-response/format.js";
import { createDegradedFinalizationFormat } from "../steps/degraded-finalization/contract.js";
import { createStableExecutionAgentDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { createPlannerDecisionFormat } from "../steps/planner-decision/format.js";
import { createSupervisorDecisionFormat } from "../steps/supervisor-decision/format.js";
import { createWorkerDecisionFormat } from "../steps/worker-decision/format.js";
import { loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";

function executionDecisionFormat(): ModelGatewayJsonSchemaFormat {
  return createStableExecutionAgentDecisionFormat({
    capabilities: loadFullExecutionCatalog().descriptors, capabilityCatalogGroupIds: [], activeCapabilityCatalogGroupIds: null,
    includeAcknowledgement: true, includeTitle: true, includeWorkingDirectory: true, allowWorkPlan: true,
    allowUserInteraction: true, allowMemoryRecall: true, allowPlanner: true, allowAuditor: false,
    allowDirectResponse: true, allowMemoryAuthoring: true,
  });
}

const RUNTIME_FORMATS: Readonly<Record<string, () => ModelGatewayJsonSchemaFormat>> = {
  supervisor: () => createSupervisorDecisionFormat({ includeAcknowledgement: true, includeTitle: true, allowMemoryRecall: true, includeResponseRecommendation: true }),
  planner: () => createPlannerDecisionFormat(),
  worker: () => createWorkerDecisionFormat(),
  rootResponse: () => createRootAuthoredResponseFormat(4000),
  semanticCompaction: () => createSemanticCompactionFormat([
    { sourceRef: "s1" }, { sourceRef: "s2" },
  ] as unknown as Parameters<typeof createSemanticCompactionFormat>[0], 2000),
  sessionMemory: () => createSessionMemoryCompactionFormat(),
  superWholeSource: () => SUPER_WHOLE_SOURCE_FORMAT,
  degradedFinalization: () => createDegradedFinalizationFormat(),
  executionDecision: executionDecisionFormat,
};

function anthropicRequest(format: ModelGatewayJsonSchemaFormat): ModelGatewayRequest {
  return {
    messages: [{ role: "user", content: "Go." }], format,
    modelPolicy: {
      providers: { anthropic: { type: "anthropic" } },
      profiles: { claude: { provider: "anthropic", model: "claude-haiku-5-5", contextWindowTokens: 200_000 } },
      defaults: { profileId: "claude" },
    },
  };
}

describe("runtime schemas on the Anthropic provider", () => {
  test("each runtime format is enforced by the provider or travels unenforced for a stated reason", () => {
    const outcomes = Object.fromEntries(Object.keys(RUNTIME_FORMATS).map((name) => {
      const projection = projectAnthropicFormat(RUNTIME_FORMATS[name]!());
      if (projection.transport !== "tool") throw new Error(`expected tool transport, got ${projection.transport}`);
      return [name, projection.enforcement.strict ? "enforced" : projection.enforcement.reason];
    }));
    expect(outcomes).toEqual({
      supervisor: "enforced", planner: "enforced", worker: "enforced", semanticCompaction: "enforced",
      sessionMemory: "enforced", superWholeSource: "enforced", degradedFinalization: "enforced",
      // Numeric bounds cannot be enforced, and the decision schema is also over the union limit.
      rootResponse: "unenforceable_keyword", executionDecision: "unenforceable_keyword",
    });
  });

  test.each(Object.keys(RUNTIME_FORMATS))("%s loses nothing but the array bound the provider rejects", (name) => {
    const format = RUNTIME_FORMATS[name]!();
    const projection = projectAnthropicFormat(format);
    if (projection.transport !== "tool") throw new Error(`expected tool transport, got ${projection.transport}`);
    expect(projection.toolName).toBe(format.name);
    // An unenforced schema is the live contract itself; an enforced one is a copy without `maxItems`.
    if (!projection.enforcement.strict) { expect(projection.schema).toBe(format.schema); return; }
    const withoutArrayBound = JSON.stringify(format.schema, (key, value: unknown) => (key === "maxItems" ? undefined : value));
    expect(JSON.stringify(projection.schema)).toBe(withoutArrayBound);
    expect(projection.enforcement.removedConstraints.every(({ keyword }) => keyword === "maxItems")).toBe(true);
  });

  test.each(Object.keys(RUNTIME_FORMATS))("%s never reaches the provider's grammar-compiled format", (name) => {
    const requestBody = anthropicRequest(RUNTIME_FORMATS[name]!());
    const payload = buildAnthropicMessagesPayload({ requestBody, invocation: resolveModelInvocation(requestBody) });
    expect(payload.output_config ?? {}).not.toHaveProperty("format");
    expect(payload.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
    expect(resolveAnthropicToolOutputName(payload)).toBe(RUNTIME_FORMATS[name]!().name);
  });
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/policy/invocation-policy.js";
import {
  messageDelta, messageStart, messageStop, sse, textBlock, toolUseBlock,
} from "../../model-gateway/providers/anthropic/__tests__/anthropic-fixture.js";
import { createAnthropicProviderAdapter } from "../../model-gateway/providers/anthropic/adapter.js";
import type { ModelGatewayRequest } from "../../model-gateway/types.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";

type Fixture = Awaited<ReturnType<typeof createControlsEvidenceFixture>>;
type ToolCall = Readonly<{ toolName: string; input: unknown }>;

const policy = {
  providers: { test: { type: "anthropic", apiKeyEnv: "ANTHROPIC_ACCEPTANCE_KEY" } },
  profiles: { test: { provider: "test", model: "claude-haiku-5-5", contextWindowTokens: 32000 } },
  defaults: { profileId: "test" },
} as const;
const validDecision = { decision: { action: "respond" } };
const commandArgumentsOnly = { command: "cat evidence/source-01.md" };

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_ACCEPTANCE_KEY", "fixture-only");
  configureDebugLogger({ enabled: false });
});
afterEach(() => { vi.unstubAllEnvs(); resetDebugLoggerConfig(); });

/** A request without a tool but with an enforced response format is answered in text, as the provider does. */
const RESPONSE_FORMAT = "response_format";

/** One provider response in which the model made exactly this tool call, or wrote its input as the response. */
function providerResponse(call: ToolCall, carrier: string): Response {
  const output = carrier === RESPONSE_FORMAT
    ? [...textBlock(0, JSON.stringify(call.input)), messageDelta("end_turn")]
    : [...toolUseBlock(0, call.toolName, JSON.stringify(call.input)), messageDelta("tool_use")];
  return new Response(sse([messageStart, ...output, messageStop]));
}

/** Sends every model call of the runtime through the real Anthropic adapter; the model answers with `calls` in order. */
function answerThroughAnthropic(fixture: Fixture, calls: readonly ToolCall[]) {
  const declaredTools: string[] = [];
  fixture.invoke.mockImplementation(async (input) => {
    const call = calls[Math.min(declaredTools.length, calls.length - 1)]!;
    const requestBody = { ...input, modelPolicy: policy } as ModelGatewayRequest;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { tools?: { name: string }[]; output_config?: { format?: unknown } };
      const carrier = body.tools?.[0]?.name ?? (body.output_config?.format ? RESPONSE_FORMAT : "none");
      declaredTools.push(carrier);
      return providerResponse(call, carrier);
    });
    const result = await createAnthropicProviderAdapter().invoke({
      endpoint: "raw", requestBody, invocation: resolveModelInvocation(requestBody), fetchImpl,
    });
    if (result.kind !== "raw") throw new Error(`expected a raw provider result, got ${result.kind}`);
    return { text: result.body.text as string, meta: {} };
  });
  return declaredTools;
}

function decide(fixture: Fixture) {
  const head = fixture.ledger.current();
  return runExecutionAgentDecision(fixture.request, {
    head, call: activeEvidenceCall(head), steeringSnapshot: fixture.steering.snapshot(),
    includeAcknowledgement: false, includeTitle: false, allowPlanner: false, allowAuditor: false,
  });
}

test("a valid decision sent under another tool's name is accepted at once, and it alone decides the action", async () => {
  const fixture = await createControlsEvidenceFixture();
  const declaredTools = answerThroughAnthropic(fixture, [{ toolName: "execute_command", input: validDecision }]);
  await expect(decide(fixture)).resolves.toMatchObject({ decision: { action: "respond" } });
  // The request declared only the decision tool; the name the model used never selects an action.
  expect(declaredTools).toEqual(["execution_agent_decision"]);
});

test("command arguments sent under a tool's name are rejected, nothing runs, and the correction succeeds", async () => {
  const fixture = await createControlsEvidenceFixture();
  const declaredTools = answerThroughAnthropic(fixture, [
    { toolName: "execute_command", input: commandArgumentsOnly },
    { toolName: "execution_agent_decision", input: validDecision },
  ]);
  await expect(decide(fixture)).resolves.toMatchObject({ decision: { action: "respond" } });
  // The second call is the runtime's own repair attempt for the rejected output, enforced as the response format.
  expect(declaredTools).toEqual(["execution_agent_decision", RESPONSE_FORMAT]);
  expect(fixture.invoke.mock.calls[1]![0]).toHaveProperty("structuredOutputRepair");
});

test("a model that keeps sending command arguments ends as invalid output, not as a provider failure", async () => {
  const fixture = await createControlsEvidenceFixture();
  const declaredTools = answerThroughAnthropic(fixture, [{ toolName: "execute_command", input: commandArgumentsOnly }]);
  await expect(decide(fixture)).rejects.toMatchObject({ name: "StructuredModelInvalidOutputError" });
  expect(declaredTools).toEqual(["execution_agent_decision", RESPONSE_FORMAT, RESPONSE_FORMAT]);
});

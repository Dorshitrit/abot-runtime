import { describe, expect, test } from "vitest";

import { MODEL_STEPS } from "../../../shared/model-steps.js";
import { shouldUseStableExecutionContextPrefix } from "../../policy/context-prefix-policy.js";
import { resolveModelInvocation } from "../../policy/invocation-policy.js";
import type { ModelGatewayRequest } from "../../types.js";
import { createProviderEnvelopeFingerprint } from "../envelope-budget.js";
import { anthropicRequest } from "./__tests__/anthropic-fixture.js";
import { buildAnthropicInputTokenCountPayload, buildAnthropicMessagesPayload } from "./payload.js";

const EPHEMERAL = { type: "ephemeral" };
const nullable = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`f${index}`, { type: ["string", "null"] }]));
const decisionFormat = { type: "json_schema", name: "decision",
  schema: { type: "object", additionalProperties: false, required: Object.keys(nullable), properties: nullable } };

const HISTORY: unknown[] = [
  { role: "system", content: "Role." },
  { role: "system", content: "Catalog." },
  { role: "user", content: "Request." },
  { role: "assistant", content: "", toolCalls: [{ callId: "call_1", name: "read_text", arguments: "{}" }] },
  { role: "tool", toolCallId: "call_1", toolName: "read_text", content: "File A" },
  { role: "assistant", content: "", toolCalls: [{ callId: "call_2", name: "read_text", arguments: "{}" }] },
  { role: "tool", toolCallId: "call_2", toolName: "read_text", content: "File B" },
  { role: "system", content: "Activation state." },
];

function cachedRequest(overrides: Partial<ModelGatewayRequest> = {}, options: Record<string, unknown> = { prompt_cache_options: { mode: "implicit" } }) {
  const request = anthropicRequest({ modelStep: MODEL_STEPS.EXECUTION_DECISION, messages: HISTORY, format: decisionFormat, ...overrides });
  request.modelPolicy!.profiles!.claude!.options = options;
  return request;
}

function build(request: ModelGatewayRequest): Record<string, unknown> {
  return buildAnthropicMessagesPayload({ requestBody: request, invocation: resolveModelInvocation(request) });
}

function breakpoints(payload: Record<string, unknown>): string[] {
  const found: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (Array.isArray(value)) { value.forEach((entry, index) => visit(entry, `${path}[${index}]`)); return; }
    if (!value || typeof value !== "object") return;
    if ("cache_control" in value) found.push(path);
    for (const [key, entry] of Object.entries(value)) if (key !== "input_schema") visit(entry, `${path}.${key}`);
  };
  visit(payload, "$");
  return found.sort();
}

function withoutBreakpoints(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, entry: unknown) => (key === "cache_control" ? undefined : entry)));
}

describe("anthropic prompt cache", () => {
  test("joins the stable execution prefix only when the profile opts in", () => {
    expect(shouldUseStableExecutionContextPrefix(cachedRequest())).toBe(true);
    expect(shouldUseStableExecutionContextPrefix(cachedRequest({}, {}))).toBe(false);
    expect(shouldUseStableExecutionContextPrefix(cachedRequest({ modelStep: MODEL_STEPS.EXECUTION_RESPONSE }))).toBe(false);
  });

  test("marks the tool, the system prompt and the end of the cacheable prefix", () => {
    const payload = build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5 }));
    expect(breakpoints(payload)).toEqual(["$.messages[2].content[0]", "$.system[2]", "$.tools[0]"]);
    const boundaryBlock = (payload.messages as { content: Record<string, unknown>[] }[])[2]!.content[0]!;
    expect(boundaryBlock).toMatchObject({ type: "text", cache_control: EPHEMERAL });
    for (const expected of ["call_1", "File A"]) expect(boundaryBlock.text).toContain(expected);
  });

  test("keeps the static breakpoints when the runtime boundary is unusable", () => {
    for (const index of [undefined, 0, HISTORY.length, 1.5]) {
      const payload = build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: index }));
      expect(breakpoints(payload)).toEqual(["$.system[2]", "$.tools[0]"]);
    }
  });

  test("lets a boundary inside the leading system prompt share the system breakpoint", () => {
    const payload = build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 2 }));
    expect(breakpoints(payload)).toEqual(["$.system[2]", "$.tools[0]"]);
  });

  test("sends no breakpoints without the opt-in or outside the execution decision step", () => {
    expect(breakpoints(build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5 }, {})))).toEqual([]);
    expect(breakpoints(build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5 }, { prompt_cache_options: { mode: "implicit", ttl: "1h" } })))).toEqual([]);
    expect(breakpoints(build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5, modelStep: MODEL_STEPS.EXECUTION_RESPONSE })))).toEqual([]);
  });

  test("never changes earlier bytes when the boundary advances", () => {
    const first = build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5 }));
    const advanced = build(cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 7 }));
    expect(breakpoints(advanced)).toEqual(["$.messages[4].content[0]", "$.system[2]", "$.tools[0]"]);
    expect(withoutBreakpoints(advanced)).toEqual(withoutBreakpoints(first));
  });

  test("does not mutate the caller's messages or schema", () => {
    const request = cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5 });
    const before = JSON.stringify({ messages: request.messages, format: request.format });
    build(request);
    expect(JSON.stringify({ messages: request.messages, format: request.format })).toBe(before);
  });

  test("counts the same marked envelope it sends", () => {
    const request = cachedRequest({ promptCacheBoundaryBeforeMessageIndex: 5 });
    const input = { requestBody: request, invocation: resolveModelInvocation(request) };
    const counted = buildAnthropicInputTokenCountPayload(input);
    expect(breakpoints(counted)).toEqual(["$.messages[2].content[0]", "$.system[2]", "$.tools[0]"]);
    expect(createProviderEnvelopeFingerprint(counted)).toBe(createProviderEnvelopeFingerprint(build(request)));
  });

  test("leaves the breakpoint off an empty text block", () => {
    const payload = build(cachedRequest({
      messages: [{ role: "user", content: "" }, { role: "assistant", content: "Hello." }, { role: "user", content: "Go." }],
      promptCacheBoundaryBeforeMessageIndex: 1,
    }));
    expect(breakpoints(payload)).toEqual(["$.system[0]", "$.tools[0]"]);
  });
});

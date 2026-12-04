import { describe, expect, test } from "vitest";

import { resolveModelInvocation } from "../../policy/invocation-policy.js";
import type { ModelGatewayRequest } from "../../types.js";
import { anthropicRequest } from "./__tests__/anthropic-fixture.js";
import {
  buildAnthropicInputTokenCountPayload,
  buildAnthropicMessagesPayload,
  resolveAnthropicToolOutputName,
} from "./payload.js";
import { createAnthropicStrictToolRefusals } from "./strict-tool-refusals.js";

function build(overrides: Partial<ModelGatewayRequest>, model?: string): Record<string, unknown> {
  const requestBody = anthropicRequest(overrides, model);
  return buildAnthropicMessagesPayload({ requestBody, invocation: resolveModelInvocation(requestBody) });
}

const text = (value: string) => [{ type: "text", text: value }];
const FOLDED = "System instruction from the runtime (not written by the user):";

describe("anthropic payload", () => {
  test("moves leading system messages to the top-level system field in order", () => {
    const payload = build({ messages: [
      { role: "system", content: "Role." }, { role: "system", content: "Rules." }, { role: "user", content: "Hi" },
    ] });
    expect(payload.system).toEqual([...text("Role."), ...text("Rules.")]);
    expect(payload.messages).toEqual([{ role: "user", content: text("Hi") }]);
    expect(payload).toMatchObject({ model: "claude-opus-5-5", stream: true, thinking: { type: "adaptive", display: "summarized" } });
    expect(payload).not.toHaveProperty("temperature");
    expect(payload).not.toHaveProperty("top_p");
  });

  test("keeps a mid-conversation system message where the provider accepts it", () => {
    const payload = build({ messages: [
      { role: "user", content: "Hi" }, { role: "system", content: "Be brief." }, { role: "assistant", content: "Hello." },
      { role: "user", content: "Again" }, { role: "system", content: "One word." }, { role: "system", content: "Lowercase." },
    ] });
    expect(payload.messages).toEqual([
      { role: "user", content: text("Hi") }, { role: "system", content: text("Be brief.") },
      { role: "assistant", content: text("Hello.") }, { role: "user", content: text("Again") },
      { role: "system", content: text("One word.") }, { role: "system", content: text("Lowercase.") },
    ]);
  });

  test("folds a system message into a labelled user turn where a system turn would be rejected", () => {
    const afterAssistant = build({ messages: [
      { role: "user", content: "Hi" }, { role: "assistant", content: "Hello." },
      { role: "system", content: "Be brief." }, { role: "user", content: "Again" },
    ] });
    expect(afterAssistant.messages).toEqual([
      { role: "user", content: text("Hi") }, { role: "assistant", content: text("Hello.") },
      { role: "user", content: text(`${FOLDED}\nBe brief.`) }, { role: "user", content: text("Again") },
    ]);
    const betweenUsers = build({ messages: [
      { role: "user", content: "Hi" }, { role: "system", content: "Be brief." }, { role: "user", content: "Again" },
    ] });
    expect((betweenUsers.messages as { role: string }[]).map(({ role }) => role)).toEqual(["user", "user", "user"]);
  });

  test("replays tool history as text records in user turns, never as callable tool blocks", () => {
    const payload = build({ messages: [
      { role: "user", content: "Dog?" },
      { role: "assistant", content: "", toolCalls: [
        { callId: "call_1", name: "recall_memory", arguments: "{\"query\":\"dog\"}" },
        { callId: "exec:2/b", name: "read_text", arguments: "{}" },
      ] },
      { role: "tool", toolCallId: "call_1", toolName: "recall_memory", content: "Rex" },
      { role: "tool", toolCallId: "exec:2/b", toolName: "read_text", content: "",
        attachments: [{ id: "a", kind: "image", mimeType: "image/png", storageRef: "s", data: "AAAA", toolEvidence: { executionId: "exec:2/b" } }] },
      { role: "user", content: "Thanks" },
    ] });
    const messages = payload.messages as { role: string; content: { type: string; text?: string }[] }[];
    expect(messages.map(({ role }) => role)).toEqual(["user", "user", "user", "user", "user"]);
    expect(messages.flatMap(({ content }) => content.map(({ type }) => type)))
      .toEqual(["text", "text", "text", "text", "text", "image", "text"]);
    const [, calls, firstResult, secondResult, last] = messages;
    // Each record names its tool and call id, and carries the arguments or the output verbatim.
    for (const expected of ["recall_memory", "call_1", "{\"query\":\"dog\"}"]) expect(calls!.content[0]!.text).toContain(expected);
    for (const expected of ["read_text", "exec:2/b", "{}"]) expect(calls!.content[1]!.text).toContain(expected);
    for (const expected of ["recall_memory", "call_1", "Rex"]) expect(firstResult!.content[0]!.text).toContain(expected);
    for (const expected of ["read_text", "exec:2/b"]) expect(secondResult!.content[0]!.text).toContain(expected);
    expect(secondResult!.content[1]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
    expect(last).toEqual({ role: "user", content: text("Thanks") });
    expect(payload).not.toHaveProperty("tools");
    expect(payload).not.toHaveProperty("tool_choice");
  });

  test("keeps a system message after replayed history and folds one that precedes it", () => {
    const payload = build({ messages: [
      { role: "user", content: "Go" }, { role: "system", content: "Catalog." },
      { role: "assistant", content: "", toolCalls: [{ callId: "call_1", name: "read_text", arguments: "{}" }] },
      { role: "tool", toolCallId: "call_1", toolName: "read_text", content: "File A" },
      { role: "system", content: "Now." },
    ] });
    const messages = payload.messages as { role: string; content: { text: string }[] }[];
    expect(messages.map(({ role }) => role)).toEqual(["user", "user", "user", "user", "system"]);
    expect(messages[1]!.content[0]!.text).toBe(`${FOLDED}\nCatalog.`);
    expect(messages[4]!.content).toEqual(text("Now."));
  });

  test("sends user images as base64 blocks", () => {
    const payload = build({ messages: [{ role: "user", content: "What is this?",
      attachments: [{ id: "a", kind: "image", mimeType: "image/jpeg", storageRef: "s", data: "BBBB" }] }] });
    expect(payload.messages).toEqual([{ role: "user", content: [
      ...text("What is this?"), { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } },
    ] }]);
  });

  test("maps a supported reasoning effort and leaves unsupported ones to the provider default", () => {
    expect(build({ reasoningOverride: "high" }).output_config).toEqual({ effort: "high" });
    expect(build({ reasoningOverride: "minimal" })).not.toHaveProperty("output_config");
    expect(build({ reasoningOverride: "none" })).not.toHaveProperty("output_config");
  });

  test("declares an enforced tool for a schema that asks for it, never the grammar-compiled format", () => {
    const schema = { type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", maxItems: 3, items: { type: "string", maxLength: 9 } } } };
    const requestBody = anthropicRequest({ format: { type: "json_schema", name: "list", strict: true, schema } });
    const input = { requestBody, invocation: resolveModelInvocation(requestBody) };
    const enforced = { type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", items: { type: "string", maxLength: 9 } } } };
    const payload = buildAnthropicMessagesPayload(input);
    expect(payload.tools).toEqual([{ name: "list", input_schema: enforced, strict: true }]);
    expect(payload.output_config ?? {}).not.toHaveProperty("format");
    expect(resolveAnthropicToolOutputName(payload)).toBe("list");
    expect(buildAnthropicInputTokenCountPayload(input).tools).toEqual(payload.tools);
  });

  test("sends the schema unchanged and unenforced when enforcement is withheld or was refused before", () => {
    const schema = { type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", maxItems: 3, items: { type: "string" } } } };
    const requestBody = anthropicRequest({ format: { type: "json_schema", name: "list", strict: true, schema } });
    const input = { requestBody, invocation: resolveModelInvocation(requestBody) };
    const unenforced = [{ name: "list", input_schema: schema }];
    expect(buildAnthropicMessagesPayload(input, { strictTools: false }).tools).toEqual(unenforced);
    const strictToolRefusals = createAnthropicStrictToolRefusals();
    expect(buildAnthropicMessagesPayload(input, { strictToolRefusals }).tools).toEqual([expect.objectContaining({ strict: true })]);
    strictToolRefusals.remember("list", schema);
    expect(buildAnthropicMessagesPayload(input, { strictToolRefusals }).tools).toEqual(unenforced);
    expect(buildAnthropicInputTokenCountPayload(input, strictToolRefusals).tools).toEqual(unenforced);
  });

  test("declares no tool for plain text or schema-less JSON output", () => {
    expect(build({})).not.toHaveProperty("tools");
    const json = build({ format: "json" });
    expect(json).not.toHaveProperty("tools");
    expect(json).not.toHaveProperty("tool_choice");
    expect(resolveAnthropicToolOutputName(json)).toBeUndefined();
  });

  test("limits the declared tool to at most one call without forcing it, in the count envelope too", () => {
    const requestBody = anthropicRequest({ format: { type: "json_schema", name: "decision", schema: { type: "object" } } });
    const input = { requestBody, invocation: resolveModelInvocation(requestBody) };
    const singleCall = { type: "auto", disable_parallel_tool_use: true };
    expect(buildAnthropicMessagesPayload(input).tool_choice).toEqual(singleCall);
    expect(buildAnthropicInputTokenCountPayload(input).tool_choice).toEqual(singleCall);
  });

  test("carries a large schema as one declared tool with its original constraints", () => {
    const nullable = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`f${index}`, { type: ["string", "null"], maxLength: 5 }]));
    const schema = { type: "object", additionalProperties: false, required: Object.keys(nullable), properties: nullable };
    const payload = build({ messages: [{ role: "system", content: "Role." }, { role: "user", content: "Go" }],
      format: { type: "json_schema", name: "decision", description: "Decide.", schema } });
    expect(payload.tools).toEqual([{ name: "decision", description: "Decide.", input_schema: schema }]);
    expect(payload.output_config ?? {}).not.toHaveProperty("format");
    expect(resolveAnthropicToolOutputName(payload)).toBe("decision");
    expect((payload.system as unknown[]).length).toBe(2);
  });

  test("builds the count envelope from the same payload without generation-only fields", () => {
    const requestBody = anthropicRequest({ messages: [{ role: "system", content: "Role." }, { role: "user", content: "Hi" }] });
    const input = { requestBody, invocation: resolveModelInvocation(requestBody) };
    const { stream: _stream, ...expected } = buildAnthropicMessagesPayload(input);
    expect(buildAnthropicInputTokenCountPayload(input)).toEqual(expected);
  });

  test("rejects a conversation with no non-system turn before any request", () => {
    expect(() => build({ messages: [{ role: "system", content: "Only rules." }] }))
      .toThrow("anthropic_conversation_requires_non_system_message");
  });

  const nullable = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`f${index}`, { type: ["string", "null"] }]));
  // One union parameter over the provider's limit.
  const large = { type: "object", additionalProperties: false, required: Object.keys(nullable), properties: nullable };

  test("sends the first offered subset that fits the limits as the enforced response format, with no tool", () => {
    const schema = { type: "object", additionalProperties: false, required: ["decision"],
      properties: { decision: { type: "string", minLength: 1, maxLength: 9 } } };
    const requestBody = anthropicRequest({ reasoningOverride: "low", messages: [{ role: "user", content: "Go" }],
      format: { type: "json_schema", name: "decision", strict: true, schema: large, enforceableSubsets: [large, schema, schema] } });
    const input = { requestBody, invocation: resolveModelInvocation(requestBody) };
    const payload = buildAnthropicMessagesPayload(input);
    expect(payload.output_config).toEqual({ effort: "low", format: { type: "json_schema",
      schema: { ...schema, properties: { decision: { type: "string" } } } } });
    expect(payload).not.toHaveProperty("tools");
    expect(payload).not.toHaveProperty("tool_choice");
    expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(payload.system).toEqual(text("Return exactly one JSON object and nothing else. Do not add prose or code fences."));
    expect(resolveAnthropicToolOutputName(payload)).toBeUndefined();
    expect(buildAnthropicInputTokenCountPayload(input).output_config).toEqual(payload.output_config);
  });

  test("keeps the tool carrier and the full schema when no offered subset fits, or when enforcement is withheld", () => {
    const small = { type: "object", additionalProperties: false, required: ["decision"], properties: { decision: { type: "string" } } };
    const overLimit = build({ format: { type: "json_schema", name: "decision", strict: true, schema: small, enforceableSubsets: [large] } });
    expect(overLimit.tools).toEqual([{ name: "decision", input_schema: small, strict: true }]);
    expect(overLimit.output_config ?? {}).not.toHaveProperty("format");
    const requestBody = anthropicRequest({ format: { type: "json_schema", name: "decision", strict: true, schema: large, enforceableSubsets: [small] } });
    const withheld = buildAnthropicMessagesPayload({ requestBody, invocation: resolveModelInvocation(requestBody) }, { strictTools: false });
    expect(withheld.tools).toEqual([{ name: "decision", input_schema: large }]);
    expect(withheld.output_config ?? {}).not.toHaveProperty("format");
  });
});

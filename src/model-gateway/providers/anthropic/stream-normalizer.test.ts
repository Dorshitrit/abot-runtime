import { describe, expect, test } from "vitest";

import type { ModelGatewayEvent } from "../../types.js";
import {
  messageDelta, messageStart, messageStop, ping, sse, textBlock, thinkingBlock, toolUseBlock,
} from "./__tests__/anthropic-fixture.js";
import { bindAnthropicResponseLifetime } from "./response-lifetime.js";
import { collectAnthropicMessagesStream, forwardAnthropicMessagesStream } from "./stream.js";
import type { AnthropicToolOutputDeviation } from "./tool-output-collector.js";

async function forward(events: readonly unknown[], toolOutputName?: string): Promise<ModelGatewayEvent[]> {
  const emitted: ModelGatewayEvent[] = [];
  await forwardAnthropicMessagesStream(sse(events), { emit: (event) => emitted.push(event) }, { toolOutputName });
  return emitted;
}

/** A response to a request that declared the `decision` tool, with every deviation it reported. */
async function forwardToolOutput(body: readonly unknown[]) {
  const events: ModelGatewayEvent[] = [];
  const deviations: AnthropicToolOutputDeviation[] = [];
  await forwardAnthropicMessagesStream(sse([messageStart, ...body, messageStop]), { emit: (event) => events.push(event) },
    { toolOutputName: "decision", onToolOutputDeviation: (deviation) => deviations.push(deviation) });
  return { events, deviations };
}

const completed = expect.objectContaining({ type: "done", doneReason: null });

describe("anthropic stream normalization", () => {
  test("forwards thinking summaries and text, then completes with whole-prompt usage", async () => {
    const start = { ...messageStart, message: { ...messageStart.message,
      usage: { input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 1 } } };
    const delta = { type: "message_delta", delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 13, output_tokens_details: { thinking_tokens: 10 } } };
    const events = await forward([start, ...thinkingBlock(0, "I'm mult", "iplying."), ping, ...textBlock(1, "391"), delta, messageStop]);
    expect(events).toEqual([
      { type: "thinking", text: "I'm mult" },
      { type: "thinking", text: "iplying." },
      { type: "content", text: "391" },
      { type: "done", done: true, doneReason: null, usage: {
        inputTokens: 45, outputTokens: 13, totalTokens: 58, cachedInputTokens: 30, cacheWriteInputTokens: 5, reasoningTokens: 10,
      } },
    ]);
  });

  test("reports an output-limit completion as a truncation reason", async () => {
    const events = await forward([messageStart, ...textBlock(0, "1\n2\n"), messageDelta("max_tokens", 30), messageStop]);
    expect(events.at(-1)).toMatchObject({ type: "done", doneReason: "max_tokens" });
  });

  test("turns a refusal into a terminal error instead of output", async () => {
    const events = await forward([messageStart, ...textBlock(0, "I can't"), messageDelta("refusal"), messageStop]);
    expect(events.at(-1)).toEqual({ type: "error", error: "anthropic response refused" });
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  test("surfaces a mid-stream provider error and stops", async () => {
    const overloaded = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
    const events = await forward([messageStart, ...textBlock(0, "partial"), overloaded, messageStop]);
    expect(events.at(-1)).toEqual({ type: "error", error: "overloaded_error: Overloaded" });
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  test("never treats a bare transport end as a completed response", async () => {
    const events = await forward([messageStart, ...textBlock(0, "partial")]);
    expect(events.at(-1)).toEqual({ type: "error", error: "anthropic response not completed" });
  });

  test("returns the declared tool's input as the structured result and ignores commentary text", async () => {
    const events = await forward([
      messageStart, ...thinkingBlock(0, "Deciding."), ...textBlock(1, "Calling the tool."),
      ...toolUseBlock(2, "decision", "", "{\"decis", "ion\":{\"action\":\"respond\"}}"),
      messageDelta("tool_use"), messageStop,
    ], "decision");
    expect(events).toEqual([
      { type: "thinking", text: "Deciding." },
      { type: "content", text: "{\"decision\":{\"action\":\"respond\"}}" },
      expect.objectContaining({ type: "done", doneReason: null }),
    ]);
  });

  test("reports no deviation for one call of the declared tool", async () => {
    const { events, deviations } = await forwardToolOutput([...toolUseBlock(0, "decision", "{\"decision\":{}}"), messageDelta("tool_use")]);
    expect(events).toEqual([{ type: "content", text: "{\"decision\":{}}" }, completed]);
    expect(deviations).toEqual([]);
  });

  test.each([
    ["one call of a tool the request never declared", [...textBlock(0, "Reading the files."), ...toolUseBlock(1, "execute_command", "{\"action\":\"invoke_capability\"}"), messageDelta("tool_use")],
      "{\"action\":\"invoke_capability\"}", { kind: "wrong_tool_name", calledTools: ["execute_command"] }],
    ["its answer as text, with no call", [...textBlock(0, "{\"decis", "ion\":{}}"), messageDelta("end_turn")],
      "{\"decision\":{}}", { kind: "no_tool_call", calledTools: [] }],
    ["a tool input that is not a JSON object", [...toolUseBlock(0, "decision", "[1]"), messageDelta("tool_use")],
      "[1]", { kind: "non_object_input", calledTools: ["decision"] }],
  ])("hands the runtime parser what the model produced when it returned %s", async (_case, body, text, deviation) => {
    const { events, deviations } = await forwardToolOutput(body);
    // The stream completes: accepting the output or asking for a correction is the parser's decision.
    expect(events).toEqual([{ type: "content", text }, completed]);
    expect(deviations).toEqual([deviation]);
  });

  test.each([
    ["nothing at all", [messageDelta("end_turn")], { kind: "no_tool_call", calledTools: [] }],
    ["several calls of the declared tool", [...toolUseBlock(0, "decision", "{\"a\":1}"), ...toolUseBlock(1, "decision", "{\"a\":2}"), messageDelta("tool_use")],
      { kind: "several_tool_calls", calledTools: ["decision", "decision"] }],
  ])("completes with empty output, never picking a call, when the model returned %s", async (_case, body, deviation) => {
    const { events, deviations } = await forwardToolOutput(body);
    expect(events).toEqual([completed]);
    expect(deviations).toEqual([deviation]);
  });

  test("still fails a tool-carried response whose turn the model did not end", async () => {
    const { events, deviations } = await forwardToolOutput([...toolUseBlock(0, "decision", "{}"), messageDelta("pause_turn")]);
    expect(events).toEqual([{ type: "error", error: "anthropic response incomplete: pause_turn" }]);
    expect(deviations).toEqual([]);
  });

  test.each([
    ["with partial input", ["{\"decis"]],
    ["before any input arrived", []],
  ])("ends a tool call cut by the output limit as a truncation reason, never as partial output (%s)", async (_case, partialInput) => {
    const cut = [messageStart, ...thinkingBlock(0, "Drafting."), ...toolUseBlock(1, "decision", ...partialInput), messageDelta("max_tokens", 30), messageStop];
    expect(await forward(cut, "decision")).toEqual([
      { type: "thinking", text: "Drafting." },
      expect.objectContaining({ type: "done", doneReason: "max_tokens" }),
    ]);
    await expect(collectAnthropicMessagesStream(sse(cut), { toolOutputName: "decision" }))
      .resolves.toMatchObject({ text: "", doneReason: "max_tokens" });
  });

  test("forwards the thinking and no output when it is followed by parallel calls of the declared tool", async () => {
    const calls = [1, 2, 3, 4].flatMap((index) => toolUseBlock(index, "decision", "{\"decision\":{}}"));
    const { events, deviations } = await forwardToolOutput([...thinkingBlock(0, "Reading all four."), ...calls, messageDelta("tool_use")]);
    expect(events).toEqual([{ type: "thinking", text: "Reading all four." }, completed]);
    expect(deviations).toEqual([{ kind: "several_tool_calls", calledTools: ["decision", "decision", "decision", "decision"] }]);
  });

  test("rejects a tool call in a response that was asked for text and declared no tool", async () => {
    const events = await forward([messageStart, ...toolUseBlock(0, "recall_memory", "{}"), messageDelta("tool_use"), messageStop]);
    expect(events).toEqual([{ type: "error", error: "anthropic response requested an undeclared tool" }]);
  });

  test("collects a raw response and throws on a stream error", async () => {
    await expect(collectAnthropicMessagesStream(sse([messageStart, ...textBlock(0, "Hel", "lo"), messageDelta("end_turn"), messageStop])))
      .resolves.toMatchObject({ text: "Hello", thinking: "", usage: { inputTokens: 24, outputTokens: 5 } });
    await expect(collectAnthropicMessagesStream(sse([messageStart]))).rejects.toThrow("anthropic_stream_error: anthropic response not completed");
  });

  test("ends the upstream body at the terminal event even if the provider keeps the connection open", async () => {
    const encoder = new TextEncoder();
    let cancelled = false;
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of [messageStart, ...textBlock(0, "ok"), messageDelta("end_turn"), messageStop]) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
      },
      cancel() { cancelled = true; },
    });
    const bound = bindAnthropicResponseLifetime(new Response(upstream));
    await expect(collectAnthropicMessagesStream(bound.body!)).resolves.toMatchObject({ text: "ok" });
    expect(cancelled).toBe(true);
  });
});

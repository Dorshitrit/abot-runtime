import { markStreamRejection } from "../stream-rejection.js";
import { buildModelTokenUsage } from "../../protocol/usage.js";
import { isPlainObject } from "../../structured-output/format-contract.js";
import type { ModelGatewayEvent, ModelTokenUsage } from "../../types.js";
import type { AnthropicResponseDisconnectionEvidence } from "./response-disconnection.js";
import { AnthropicToolOutputCollector, type AnthropicToolOutputDeviation } from "./tool-output-collector.js";

export type AnthropicStreamOptions = Readonly<{
  /** Set when the structured result travels as this tool's input instead of text. */
  toolOutputName?: string;
  /** Preserve a confirmed context-window cutoff on the terminal chat error. */
  reportContextWindowCutoff?: boolean;
  disconnectionEvidence?: AnthropicResponseDisconnectionEvidence;
  /** Told once when a completed response departed from one call of the declared tool. */
  onToolOutputDeviation?: (deviation: AnthropicToolOutputDeviation) => void;
}>;

/** A turn the model ended itself, with or without a tool call. */
const COMPLETED_TURN_STOP_REASONS: ReadonlySet<string | undefined> = new Set(["tool_use", "end_turn", "stop_sequence"]);

type NormalizedEvent = Exclude<ModelGatewayEvent, { type: "done" }> | {
  type: "done"; done: true; doneReason: string | null; usage?: ModelTokenUsage;
};

function readRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readStreamError(event: Record<string, unknown>): string {
  const error = readRecord(event.error);
  const type = typeof error.type === "string" ? error.type : "";
  const message = typeof error.message === "string" ? error.message.trim() : "";
  return [type, message].filter(Boolean).join(": ") || "anthropic stream error";
}

/** One Messages SSE stream to canonical gateway events. Only `message_stop` completes it. */
export class AnthropicMessagesStreamNormalizer {
  private inputUsage: Record<string, unknown> = {};
  private outputUsage: Record<string, unknown> = {};
  private stopReason: string | undefined;
  private readonly toolOutput: AnthropicToolOutputCollector | undefined;
  private terminal = false;

  constructor(private readonly options: AnthropicStreamOptions = {}) {
    this.toolOutput = options.toolOutputName === undefined ? undefined : new AnthropicToolOutputCollector(options.toolOutputName);
  }

  get hasTerminated(): boolean { return this.terminal; }

  consume(data: unknown): NormalizedEvent[] {
    if (this.terminal) return [];
    const event = readRecord(data);
    switch (event.type) {
      case "message_start":
        this.inputUsage = readRecord(readRecord(event.message).usage);
        return [];
      case "content_block_start":
        return this.startBlock(event);
      case "content_block_delta":
        return this.consumeDelta(event);
      case "message_delta":
        return this.consumeMessageDelta(event);
      case "message_stop":
        return this.complete();
      case "error":
        return this.fail(readStreamError(event), event.error);
      default:
        // `ping`, `content_block_stop` and unknown future events carry no output.
        return [];
    }
  }

  /** A transport ending alone cannot establish that any model output completed. */
  end(): NormalizedEvent[] {
    if (this.terminal) return [];
    return this.fail("anthropic response not completed");
  }

  private startBlock(event: Record<string, unknown>): NormalizedEvent[] {
    const block = readRecord(event.content_block);
    if (block.type !== "tool_use") return [];
    // A text response has no tool to carry a result, so a call there is not output at all.
    if (!this.toolOutput) return this.fail("anthropic response requested an undeclared tool");
    this.toolOutput.startCall(event.index, block.name);
    return [];
  }

  private consumeDelta(event: Record<string, unknown>): NormalizedEvent[] {
    const delta = readRecord(event.delta);
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      return [{ type: "thinking", text: delta.thinking }];
    }
    if (delta.type === "input_json_delta") {
      if (typeof delta.partial_json === "string") this.toolOutput?.appendInput(event.index, delta.partial_json);
      return [];
    }
    const isTextOutput = delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0;
    if (!isTextOutput) return [];
    if (!this.toolOutput) return [{ type: "content", text: delta.text as string }];
    // With a tool carrier the text is held back: whether it is commentary or the answer is known only at the end.
    this.toolOutput.appendText(delta.text as string);
    return [];
  }

  private consumeMessageDelta(event: Record<string, unknown>): NormalizedEvent[] {
    const stopReason = readRecord(event.delta).stop_reason;
    if (typeof stopReason === "string") this.stopReason = stopReason;
    this.outputUsage = { ...this.outputUsage, ...readRecord(event.usage) };
    return [];
  }

  private usage(): ModelTokenUsage | undefined {
    const usage = { ...this.inputUsage, ...this.outputUsage };
    if (typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") return undefined;
    const cacheRead = readCount(usage.cache_read_input_tokens);
    const cacheWrite = readCount(usage.cache_creation_input_tokens);
    // The API reports uncached input separately; the canonical count is the whole prompt.
    return buildModelTokenUsage({
      inputTokens: usage.input_tokens + cacheRead + cacheWrite,
      outputTokens: usage.output_tokens,
      cachedInputTokens: cacheRead,
      cacheWriteInputTokens: cacheWrite,
      reasoningTokens: readRecord(usage.output_tokens_details).thinking_tokens,
    });
  }

  private complete(): NormalizedEvent[] {
    if (this.options.reportContextWindowCutoff && this.stopReason === "model_context_window_exceeded") {
      this.terminal = true;
      return [{ type: "error", error: `anthropic response incomplete: ${this.stopReason}`, providerCompletionReason: this.stopReason }];
    }
    if (this.stopReason === "refusal") return this.fail("anthropic response refused");
    if (this.toolOutput) return this.completeToolOutput(this.toolOutput);
    if (this.stopReason === "end_turn" || this.stopReason === "stop_sequence") return this.done(null);
    if (this.stopReason === "max_tokens") return this.done("max_tokens");
    return this.fail(`anthropic response incomplete: ${this.stopReason ?? "unknown_reason"}`);
  }

  /**
   * Hands over whatever the model produced. Its shape is never a reason to fail
   * the stream: acceptance and correction belong to the runtime parser.
   */
  private completeToolOutput(toolOutput: AnthropicToolOutputCollector): NormalizedEvent[] {
    // A cut call has no usable input, so nothing is returned; the reason lets the caller treat it as incomplete output.
    if (this.stopReason === "max_tokens") return this.done("max_tokens");
    if (!COMPLETED_TURN_STOP_REASONS.has(this.stopReason)) {
      return this.fail(`anthropic response incomplete: ${this.stopReason ?? "unknown_reason"}`);
    }
    const output = toolOutput.resolve();
    if (output.deviation) this.options.onToolOutputDeviation?.(output.deviation);
    this.terminal = true;
    return [...(output.text ? [{ type: "content" as const, text: output.text }] : []), this.doneEvent(null)];
  }

  private doneEvent(doneReason: string | null): NormalizedEvent {
    const usage = this.usage();
    return { type: "done", done: true, doneReason, ...(usage ? { usage } : {}) };
  }

  private done(doneReason: string | null): NormalizedEvent[] {
    this.terminal = true;
    return [this.doneEvent(doneReason)];
  }

  private fail(error: string, detail?: unknown): NormalizedEvent[] {
    this.terminal = true;
    return [markStreamRejection({ type: "error" as const, error }, detail)];
  }
}

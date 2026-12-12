import { readOpenAIStreamContextOverflow } from "./context-overflow.js";
import type { ProviderContextOverflow } from "../../protocol/provider-context-overflow.js";
import { readOpenAIFunctionResult } from "./function-result.js";
import { isOpenAIRefusalEvent } from "./refusal.js";
import { OpenAICompletedFunctionItems } from "./completed-function-items.js";
import { buildModelTokenUsage } from "../../protocol/usage.js";
import { OpenAIReasoningSummary } from "./reasoning-summary.js";
import type { OpenAIResponseDisconnectionEvidence } from "./response-disconnection.js";
import type { ModelGatewayEvent, ModelTokenUsage } from "../../types.js";
import type { ModelProviderEventSink } from "../contracts.js";

import {
  OpenAIStructuredMessageOutput,
  type OpenAIMessageOutputNormalizationDiagnostic,
} from "./structured-message-output.js";

export type { OpenAIMessageOutputNormalizationDiagnostic } from "./structured-message-output.js";

export type OpenAIResponsesStreamOptions = Readonly<{
  reasoningSummary?: boolean;
  structuredOutput?: boolean;
  requireCompletedResponse?: boolean;
  finalAnswerText?: boolean;
  reportOutputLimit?: boolean;
  assembleCompletedFunctionItems?: boolean;
  contextOverflow?: ProviderContextOverflow;
  functionOutputName?: string;
  disconnectionEvidence?: OpenAIResponseDisconnectionEvidence;
  onMessageOutputDiagnostic?: (
    diagnostic: OpenAIMessageOutputNormalizationDiagnostic,
  ) => void;
}>;

export type NormalizedOpenAIStreamEvent =
  | { type: "content"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "done";
      done: true;
      usage?: ModelTokenUsage;
      doneReason?: string;
    }
  | Extract<ModelGatewayEvent, { type: "error" }>;

function readRecord(value: unknown): Record<string, unknown> {
  const isRecord =
    value !== null && typeof value === "object" && !Array.isArray(value);
  return isRecord ? (value as Record<string, unknown>) : {};
}

function readOpenAIUsage(data: unknown): ModelTokenUsage | undefined {
  const event = readRecord(data);
  const response = readRecord(event.response);
  const usage = readRecord(response.usage);
  const inputDetails = readRecord(usage.input_tokens_details);
  const outputDetails = readRecord(usage.output_tokens_details);
  const cacheWriteDetails = readRecord(inputDetails.cache_write_tokens_details);
  return buildModelTokenUsage({
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.total_tokens,
    cachedInputTokens: inputDetails.cached_tokens,
    cacheWriteInputTokens: inputDetails.cache_write_tokens,
    cacheWriteInputTokensDetails: {
      ttl30mTokens: cacheWriteDetails.ttl_30m_tokens,
      ttl12hTokens: cacheWriteDetails.ttl_12h_tokens,
    },
    reasoningTokens: outputDetails.reasoning_tokens,
  });
}

function readOpenAIError(data: unknown): string {
  const event = readRecord(data);
  const error = readRecord(event.error);
  return (
    (typeof error.message === "string" && error.message.trim()) ||
    (typeof event.message === "string" && event.message.trim()) ||
    "openai stream error"
  );
}

function readOpenAIIncompleteReason(data: unknown): string {
  const event = readRecord(data);
  const response = readRecord(event.response);
  const incompleteDetails = readRecord(response.incomplete_details);
  const reason = incompleteDetails.reason;
  return typeof reason === "string" && reason.trim().length > 0
    ? reason.trim()
    : "unknown_reason";
}

function isMessageItemEvent(event: Record<string, unknown>): boolean {
  return event.type === "response.output_item.added" || event.type === "response.output_item.done";
}

function contentEvents(texts: readonly string[]): NormalizedOpenAIStreamEvent[] {
  return texts.map((text) => ({ type: "content", text }));
}

function isStreamError(event: NormalizedOpenAIStreamEvent): boolean {
  return event.type === "error";
}

function doneEvent(usage?: ModelTokenUsage, doneReason?: string): NormalizedOpenAIStreamEvent {
  return {
    type: "done",
    done: true,
    ...(usage ? { usage } : {}),
    ...(doneReason ? { doneReason } : {}),
  };
}

export class OpenAIResponsesStreamNormalizer {
  private readonly structuredOutput = new OpenAIStructuredMessageOutput();
  private readonly reasoningSummary?: OpenAIReasoningSummary;
  private readonly completedFunctionItems?: OpenAICompletedFunctionItems;
  private terminal = false;

  constructor(private readonly options: OpenAIResponsesStreamOptions) {
    if (options.reasoningSummary) this.reasoningSummary = new OpenAIReasoningSummary();
    if (options.assembleCompletedFunctionItems && options.functionOutputName) {
      this.completedFunctionItems = new OpenAICompletedFunctionItems();
    }
  }

  get hasTerminated(): boolean {
    return this.terminal;
  }

  consume(data: unknown): NormalizedOpenAIStreamEvent[] {
    const events = this.consumeResponse(data);
    if (this.terminal) this.reasoningSummary?.clear();
    return events;
  }

  private consumeResponse(data: unknown): NormalizedOpenAIStreamEvent[] {
    if (this.terminal) {
      return [];
    }
    const event = readRecord(data);
    this.completedFunctionItems?.observe(event);
    const isFailedResponse = event.type === "response.failed";
    if (isFailedResponse) {
      return this.fail(readOpenAIError(event.response), readOpenAIStreamContextOverflow(event, this.options.contextOverflow));
    }
    if (isOpenAIRefusalEvent(event)) {
      return this.fail("openai response refused");
    }
    const thinking: NormalizedOpenAIStreamEvent[] = (this.reasoningSummary?.consume(event) ?? [])
      .map((text) => ({ type: "thinking", text }));
    if (event.type === "response.output_text.delta") {
      return this.consumeTextDelta(event);
    }
    if (isMessageItemEvent(event)) {
      return [...thinking, ...this.consumeMessageItem(event)];
    }
    if (event.type === "response.completed") {
      return [...thinking, ...this.complete(readOpenAIUsage(data), undefined, event.response)];
    }
    if (event.type === "response.incomplete") {
      return [...thinking, ...this.consumeIncompleteResponse(data)];
    }
    if (event.type === "error") {
      return this.fail(readOpenAIError(data), readOpenAIStreamContextOverflow(event, this.options.contextOverflow));
    }
    return thinking;
  }

  finish(): NormalizedOpenAIStreamEvent[] {
    return this.end();
  }

  private consumeTextDelta(
    event: Record<string, unknown>,
  ): NormalizedOpenAIStreamEvent[] {
    if (this.options.functionOutputName) return [];
    const delta = typeof event.delta === "string" ? event.delta : "";
    if (!delta) {
      return [];
    }
    if (!this.options.structuredOutput) {
      return [{ type: "content", text: delta }];
    }

    return contentEvents(this.structuredOutput.consumeDelta(event, delta));
  }

  private consumeIncompleteResponse(
    data: unknown,
  ): NormalizedOpenAIStreamEvent[] {
    const reason = readOpenAIIncompleteReason(data);
    const response = readRecord(readRecord(data).response);
    const incompleteStatus = response.status === "incomplete" ||
      (!this.options.requireCompletedResponse && response.status === undefined);
    if (this.options.finalAnswerText && incompleteStatus && reason === "max_output_tokens") {
      this.terminal = true;
      const text = this.finishStructuredOutput(response, "output_limit");
      return text.some(isStreamError) ? text : [...text, doneEvent(readOpenAIUsage(data), reason)];
    }
    if (this.options.reportOutputLimit && reason === "max_output_tokens") {
      this.terminal = true;
      if (this.options.requireCompletedResponse) {
        return [{ type: "error", error: `openai response incomplete: ${reason}`, providerCompletionReason: reason }];
      }
      return [doneEvent(readOpenAIUsage(data), reason)];
    }
    if (this.options.requireCompletedResponse) return this.fail(`openai response incomplete: ${reason}`);
    if (!this.options.functionOutputName && reason === "max_output_tokens") {
      return this.complete(readOpenAIUsage(data), reason, readRecord(data).response);
    }
    this.terminal = true;
    return [{ type: "error", error: `openai response incomplete: ${reason}` }];
  }

  private consumeMessageItem(event: Record<string, unknown>): NormalizedOpenAIStreamEvent[] {
    if (this.options.functionOutputName) return [];
    if (!this.options.structuredOutput) return [];
    return contentEvents(this.structuredOutput.observeItem(event));
  }

  // A transport ending alone cannot establish that any model output completed.
  end(): NormalizedOpenAIStreamEvent[] {
    this.reasoningSummary?.clear();
    if (this.terminal) return [];
    if (this.options.functionOutputName) return this.fail("openai function response not completed");
    return this.fail("openai response not completed");
  }

  private finishStructuredOutput(
    response: unknown,
    terminal: "completed" | "output_limit" = "completed",
  ): NormalizedOpenAIStreamEvent[] {
    if (!this.options.structuredOutput) return [];
    const pending = this.structuredOutput.observeResponse(response);
    const result = this.structuredOutput.finish(terminal);
    if (result.error) return [{ type: "error", error: result.error }];
    const diagnostic = this.structuredOutput.diagnostic();
    if (diagnostic) this.options.onMessageOutputDiagnostic?.(diagnostic);
    return contentEvents([...pending, ...result.text]);
  }

  private fail(error: string, contextOverflow?: ProviderContextOverflow): NormalizedOpenAIStreamEvent[] {
    this.terminal = true;
    return [{ type: "error", error, ...(contextOverflow ? { contextOverflow } : {}) }];
  }

  private finishFunctionOutput(response: unknown, name: string): NormalizedOpenAIStreamEvent[] {
    const projected = this.completedFunctionItems?.project(response) ?? { response };
    if ("error" in projected) return [{ type: "error", error: projected.error }];
    const result = readOpenAIFunctionResult(projected.response, name);
    if ("error" in result) return [{ type: "error", error: result.error }];
    return [{ type: "content", text: result.text }];
  }

  private hasRequiredCompletedResponse(response: unknown): boolean {
    if (!this.options.requireCompletedResponse) return true;
    return readRecord(response).status === "completed";
  }

  private complete(
    usage: ModelTokenUsage | undefined,
    doneReason?: string,
    response?: unknown,
  ): NormalizedOpenAIStreamEvent[] {
    if (this.terminal) {
      return [];
    }
    if (!this.hasRequiredCompletedResponse(response)) {
      return this.fail("openai response not completed");
    }
    const pending = this.options.functionOutputName
      ? this.finishFunctionOutput(response, this.options.functionOutputName)
      : this.finishStructuredOutput(response);
    this.terminal = true;
    if (pending.some(isStreamError)) return pending;
    return [...pending, doneEvent(usage, doneReason)];
  }

}

export function writeNormalizedOpenAIEvents(
  events: readonly NormalizedOpenAIStreamEvent[],
  sink: ModelProviderEventSink,
): void {
  for (const event of events) {
    sink.emit(
      event.type === "done"
        ? { ...event, doneReason: event.doneReason ?? null }
        : event,
    );
  }
}

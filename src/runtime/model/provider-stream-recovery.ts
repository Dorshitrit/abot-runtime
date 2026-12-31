import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { isProviderStreamDisconnectionError } from "../../model-gateway/protocol/provider-stream-disconnection.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { ModelGatewayInvokeParams } from "../ports.js";
import { StreamArrayRepetition, type StreamRepetitionPolicy } from "./stream-array-repetition.js";
import { StreamReasoningRepetition } from "./stream-reasoning-repetition.js";

type ProviderStreamRecoveryInput<T> = Readonly<{
  invoke(
    stream: Pick<ModelGatewayInvokeParams, "abortSignal" | "onToken" | "onThinking">,
    afterReasoningLoop: boolean,
  ): Promise<T>;
  onThinking(delta: string): void;
  streamsFullReasoning?: boolean;
  onReasoningProgress(): void;
  streamRepetition?: StreamRepetitionPolicy;
  signal: AbortSignal;
  assertCurrent(): void;
  onRetry(): void;
  identity: Readonly<{ requestId: string; modelStep: string; invocationId: string }>;
}>;

class RepetitiveProviderOutput extends ModelGatewayInvocationError {
  constructor(readonly reason: "provider_stream_repetitive_output" | "provider_stream_reasoning_loop") {
    super("stream", reason);
  }
}

function needsStreamObserver<T>(input: ProviderStreamRecoveryInput<T>): boolean {
  return input.streamsFullReasoning === true || input.streamRepetition !== undefined;
}

/** A local cutoff must never cancel the step or let a buffered response reach acceptance. */
async function invokeStreamAttempt<T>(input: ProviderStreamRecoveryInput<T>, afterReasoningLoop = false): Promise<T> {
  if (!needsStreamObserver(input))
    return input.invoke({ abortSignal: input.signal, onThinking: input.onThinking }, false);
  const cutoff = new AbortController();
  const abortSignal = AbortSignal.any([input.signal, cutoff.signal]);
  const startedAt = Date.now();
  let reasoning = input.streamsFullReasoning ? new StreamReasoningRepetition(input.onReasoningProgress) : undefined;
  const observer = input.streamRepetition && new StreamArrayRepetition(input.streamRepetition, (count, bound) => {
    traceDebug("runtime.model", "provider_stream.repetition", {
      ...input.identity, count, elapsedMs: Date.now() - startedAt,
      action: bound ? "cancel_attempt" : "observe",
    });
    if (bound) cutoff.abort(new RepetitiveProviderOutput("provider_stream_repetitive_output"));
  });
  try {
    const result = await input.invoke({
      abortSignal,
      onThinking: (delta) => {
        if (abortSignal.aborted) return;
        input.onThinking(delta);
        const words = reasoning?.accept(delta);
        if (words === undefined) return;
        traceDebug("runtime.model", "provider_stream.reasoning_loop", {
          ...input.identity, words, elapsedMs: Date.now() - startedAt, action: "cancel_attempt",
        });
        cutoff.abort(new RepetitiveProviderOutput("provider_stream_reasoning_loop"));
      },
      onToken: (delta) => {
        if (abortSignal.aborted || !delta) return;
        reasoning = undefined;
        observer?.accept(delta);
      },
    }, afterReasoningLoop);
    abortSignal.throwIfAborted();
    return result;
  } catch (error) {
    input.signal.throwIfAborted();
    if (!cutoff.signal.aborted) throw error;
    input.assertCurrent();
    throw cutoff.signal.reason;
  }
}

function waitForProviderRetry(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, 250);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** One replacement provider call per logical model step, sharing its original deadline. */
export class ProviderStreamRecovery {
  private attempted = false;

  async invoke<T>(input: ProviderStreamRecoveryInput<T>): Promise<T> {
    input.signal.throwIfAborted();
    try {
      return await invokeStreamAttempt(input);
    } catch (error) {
      input.signal.throwIfAborted();
      if (!this.canRetryProviderStream(error)) throw error;
      input.assertCurrent();
      this.attempted = true;
      input.onRetry();
      traceDebug("runtime.model", "provider_stream.retry_started", input.identity);
      return this.retry(input, error instanceof RepetitiveProviderOutput && error.reason === "provider_stream_reasoning_loop");
    }
  }

  private canRetryProviderStream(error: unknown): boolean {
    if (this.attempted) return false;
    return error instanceof RepetitiveProviderOutput || isProviderStreamDisconnectionError(error);
  }

  private async retry<T>(input: ProviderStreamRecoveryInput<T>, afterReasoningLoop: boolean): Promise<T> {
    try {
      await waitForProviderRetry(input.signal);
      input.signal.throwIfAborted();
      input.assertCurrent();
      const result = await invokeStreamAttempt(input, afterReasoningLoop);
      input.signal.throwIfAborted();
      traceDebug("runtime.model", "provider_stream.recovered", input.identity);
      return result;
    } catch (error) {
      traceDebug("runtime.model", "provider_stream.retry_failed", input.identity);
      input.signal.throwIfAborted();
      throw error;
    }
  }
}

import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { isProviderStreamDisconnectionError } from "../../model-gateway/protocol/provider-stream-disconnection.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { ModelGatewayInvokeParams } from "../ports.js";
import { StreamArrayRepetition, type StreamRepetitionPolicy } from "./stream-array-repetition.js";

type ProviderStreamRecoveryInput<T> = Readonly<{
  invoke(stream: Pick<ModelGatewayInvokeParams, "abortSignal" | "onToken">): Promise<T>;
  streamRepetition?: StreamRepetitionPolicy;
  signal: AbortSignal;
  assertCurrent(): void;
  onRetry(): void;
  identity: Readonly<{ requestId: string; modelStep: string; invocationId: string }>;
}>;

class RepetitiveProviderOutput extends ModelGatewayInvocationError {
  constructor() {
    super("stream", "provider_stream_repetitive_output");
  }
}

/** A local cutoff must never cancel the step or let a buffered response reach acceptance. */
async function invokeStreamAttempt<T>(input: ProviderStreamRecoveryInput<T>): Promise<T> {
  if (!input.streamRepetition) return input.invoke({ abortSignal: input.signal });
  const cutoff = new AbortController();
  const abortSignal = AbortSignal.any([input.signal, cutoff.signal]);
  const startedAt = Date.now();
  const observer = new StreamArrayRepetition(input.streamRepetition, (count, bound) => {
    traceDebug("runtime.model", "provider_stream.repetition", {
      ...input.identity, count, elapsedMs: Date.now() - startedAt,
      action: bound ? "cancel_attempt" : "observe",
    });
    if (bound) cutoff.abort(new RepetitiveProviderOutput());
  });
  try {
    const result = await input.invoke({
      abortSignal,
      onToken: (delta) => {
        if (!abortSignal.aborted) observer.accept(delta);
      },
    });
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
    }
    return this.retry(input);
  }

  private canRetryProviderStream(error: unknown): boolean {
    if (this.attempted) return false;
    return error instanceof RepetitiveProviderOutput || isProviderStreamDisconnectionError(error);
  }

  private async retry<T>(input: ProviderStreamRecoveryInput<T>): Promise<T> {
    try {
      await waitForProviderRetry(input.signal);
      input.signal.throwIfAborted();
      input.assertCurrent();
      const result = await invokeStreamAttempt(input);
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

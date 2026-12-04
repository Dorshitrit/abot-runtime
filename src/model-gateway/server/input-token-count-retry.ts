import type { InputTokenCountRetryOutcome } from "../observability/input-token-count-diagnostics.js";

/** Node fetch wraps the socket error in a TypeError. Never classify by message text. */
function isCountConnectionReset(error: unknown): boolean {
  let foundReset = false;
  for (let depth = 0; depth < 8 && error instanceof Error; depth++) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return false;
    if ("code" in error) {
      if (error.code !== "ECONNRESET") return false;
      foundReset = true;
    }
    error = error.cause;
  }
  return foundReset && !(error instanceof Error);
}

/** One retry budget per logical count, even if an adapter negotiates another payload. */
export function createInputTokenCountRetry(
  fetchImpl: typeof fetch,
  report: (outcome: InputTokenCountRetryOutcome) => void,
): typeof fetch {
  let retried = false;
  return async (input, init) => {
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      if (retried || !isCountConnectionReset(error)) throw error;
      // All supported count endpoints send serialized JSON. A Request body can be one-shot.
      if (input instanceof Request || init?.method !== "POST" || typeof init.body !== "string") throw error;
      init.signal?.throwIfAborted();
    }
    retried = true;
    report("started");
    try {
      init.signal?.throwIfAborted();
      const response = await fetchImpl(input, init);
      report("response_received");
      return response;
    } catch (error) {
      report("failed");
      throw error;
    }
  };
}

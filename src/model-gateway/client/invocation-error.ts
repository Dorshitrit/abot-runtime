import { attachModelGatewayInvocationUserMessage } from "./user-message.js";

export type ModelGatewayInvocationFailureKind =
  | "network"
  | "http"
  | "stream"
  | "inactivity"
  | "missing_stream";

/** A failed transport attempt, distinct from local validation or callbacks. */
export class ModelGatewayInvocationError extends Error {
  constructor(
    readonly kind: ModelGatewayInvocationFailureKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ModelGatewayInvocationError";
    attachModelGatewayInvocationUserMessage(this, kind);
  }
}

/** A provider-reported cutoff on a stream that requires a completed response. */
export class ModelGatewayOutputLimitError extends ModelGatewayInvocationError {
  constructor(message: string, readonly providerCompletionReason: "max_output_tokens" | "model_context_window_exceeded" = "max_output_tokens") {
    super("stream", message);
    this.name = "ModelGatewayOutputLimitError";
  }
}

export function wrapModelGatewayTransportError(
  kind: "network" | "stream",
  cause: unknown,
): ModelGatewayInvocationError {
  return new ModelGatewayInvocationError(
    kind,
    readTransportFailureMessage(kind, cause),
    { cause },
  );
}

function readTransportFailureMessage(
  kind: "network" | "stream",
  cause: unknown,
): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "string") return cause;
  return `model_gateway_${kind}_failed`;
}

/** Only fetch rejection is classified; request construction stays with callers. */
export async function fetchModelGatewayResponse(
  url: string,
  init: RequestInit,
  abortSignal: AbortSignal,
  options: Readonly<{ preserveErrorIdentity?: boolean }> = {},
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error: unknown) {
    if (abortSignal.aborted) throw error;
    if (!options.preserveErrorIdentity) throw wrapModelGatewayTransportError("network", error);
    if (error instanceof Error) attachModelGatewayInvocationUserMessage(error, "network");
    throw error;
  }
}

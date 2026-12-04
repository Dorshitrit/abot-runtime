import { traceDebug } from "../../../runtime/observability/debug-logger.js";
import type { AnthropicFormatProjection, AnthropicToolEnforcement } from "../../structured-output/projection.js";
import type { ModelProviderInvocationParams } from "../contracts.js";
import type { AnthropicToolOutputDeviation } from "./tool-output-collector.js";

function serializeDiagnosticError(error: unknown): { name: string; message: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "Error", message: String(error) };
}

function isAbortError(error: unknown): boolean {
  return !!error && typeof error === "object" && "name" in error && error.name === "AbortError";
}

/** Every constraint the provider copy lost is named, so a removal is never silent. */
function describeToolEnforcement(enforcement: AnthropicToolEnforcement): Record<string, unknown> {
  if (!enforcement.strict) return { strict: false, strictWithheldReason: enforcement.reason };
  return { strict: true, removedConstraints: enforcement.removedConstraints };
}

/** The structured-output transport chosen for a request is observable per request. */
export function emitAnthropicFormatDiagnostics(
  params: Pick<ModelProviderInvocationParams, "requestBody">,
  projection: AnthropicFormatProjection,
): void {
  const requestId = typeof params.requestBody.debugRequestId === "string" ? params.requestBody.debugRequestId : "";
  const modelStep = typeof params.requestBody.modelStep === "string" ? params.requestBody.modelStep : "";
  if (projection.transport === "text") return;
  traceDebug("model-gateway.server", "schema.projection.transport_selected", {
    requestId, modelStep, provider: "anthropic", transport: projection.transport,
    ...(projection.transport === "tool" ? describeToolEnforcement(projection.enforcement) : {}),
    ...(projection.transport === "json_output"
      ? { strict: true, subsetIndex: projection.subsetIndex, removedConstraints: projection.removedConstraints } : {}),
  });
}

/**
 * The model departed from "one call of the declared tool". The response still
 * reaches the runtime parser; this names the departure so a log can tell it
 * from an ordinary wrong shape.
 */
export function emitAnthropicToolOutputDeviation(
  params: Pick<ModelProviderInvocationParams, "requestBody">,
  declaredTool: string | undefined,
  deviation: AnthropicToolOutputDeviation,
): void {
  traceDebug("model-gateway.server", "anthropic.tool_output.deviation", {
    requestId: typeof params.requestBody.debugRequestId === "string" ? params.requestBody.debugRequestId : "",
    modelStep: typeof params.requestBody.modelStep === "string" ? params.requestBody.modelStep : "",
    declaredTool: declaredTool ?? "",
    deviation: deviation.kind,
    calledTools: deviation.calledTools,
  });
}

export function emitAnthropicStreamTermination(
  params: ModelProviderInvocationParams, startedAt: number, error?: unknown,
): void {
  const aborted = isAbortError(error);
  traceDebug("model-gateway.server", "anthropic.stream.terminated", {
    requestId: typeof params.requestBody.debugRequestId === "string" ? params.requestBody.debugRequestId : "",
    endpoint: params.endpoint,
    modelStep: typeof params.requestBody.modelStep === "string" ? params.requestBody.modelStep : "",
    profileId: params.invocation.profile.id, providerId: params.invocation.profile.providerId,
    provider: params.invocation.profile.provider, model: params.invocation.model,
    elapsedMs: Date.now() - startedAt,
    outcome: error === undefined ? "completed" : aborted ? "aborted" : "failed",
    abortRequested: aborted,
    ...(error !== undefined ? { error: serializeDiagnosticError(error) } : {}),
  });
}

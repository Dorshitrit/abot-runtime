import { isProviderConnectionFailure } from "../connection-failure.js";
import { fetchProviderWithTrace } from "../../model-io-trace.js";
import type { ProviderUserErrorPresentation } from "../../protocol/provider-user-error.js";
import type { ModelProviderInvocationError } from "../contracts.js";
import { isAbortFailure } from "./stream-diagnostics.js";

type TracedProviderResponse = Awaited<ReturnType<typeof fetchProviderWithTrace>>;

export async function fetchOllamaProviderResponse(
  params: Parameters<typeof fetchProviderWithTrace>[0] & { abortSignal?: AbortSignal },
): Promise<TracedProviderResponse | ModelProviderInvocationError> {
  try {
    return await fetchProviderWithTrace(params);
  } catch (error) {
    if (params.abortSignal?.aborted || isAbortFailure(error)) throw error;
    if (!isProviderConnectionFailure(error)) throw error;
    // fetchProviderWithTrace has already settled its failure trace.
    console.error(error);
    return {
      kind: "error",
      statusCode: 500,
      message: "server error",
      presentation: { code: "ollama_unreachable", endpoint: params.url },
    };
  }
}

export function isOllamaProviderRequestFailure(
  result: TracedProviderResponse | ModelProviderInvocationError,
): result is ModelProviderInvocationError {
  return "kind" in result && result.kind === "error";
}

export function resolveOllamaHttpFailurePresentation(options: {
  status: number;
  body: string;
  model: string;
  endpoint: string;
}): ProviderUserErrorPresentation | undefined {
  if (options.status !== 404 || !isOllamaMissingModelResponse(options.body, options.model))
    return undefined;
  return {
    code: "ollama_model_not_found", endpoint: options.endpoint, model: options.model,
  };
}

function isOllamaMissingModelResponse(body: string, model: string): boolean {
  if (body.length > 4_096) return false;
  let value: unknown;
  try { value = JSON.parse(body); } catch { return false; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const error = (value as Record<string, unknown>).error;
  return error === `model '${model}' not found` ||
    error === `model '${model}' not found, try pulling it first`;
}

import { createHash } from "node:crypto";
import { permitsModelContentTrace } from "../observability/content-trace-policy.js";
import { PROVIDER_USER_ERROR_HEADER } from "../protocol/provider-user-error.js";
import { fetchModelGatewayResponse } from "./invocation-error.js";
import { attachModelGatewayHttpUserMessage } from "./user-message.js";
import { withModelIssues } from "./model-issues.js";

import { traceDebug } from "../../runtime/observability/debug-logger.js";
import { InputTokenCountDiagnostics } from "../observability/input-token-count-diagnostics.js";
import { toolMediaSafeMessage } from "../observability/tool-media-privacy.js";
import type {
  ModelGatewayInputTokenCountParams,
  ModelGatewayInputTokenCountResult,
} from "../types.js";
import type { ModelGatewayClientOptions } from "./contracts.js";
import {
  buildChatGatewayRequestBody,
  projectChatGatewayMessages,
} from "./message-projection.js";
import { resolveClientOptions } from "./options.js";

const INPUT_TOKEN_COUNT_CACHE_MAX_ENTRIES = 64;

export type InputTokenCountCache = Map<
  string,
  ModelGatewayInputTokenCountResult
>;

function createInputTokenCountCacheKey(
  provider: string,
  requestBody: Readonly<Record<string, unknown>>,
): string {
  return createHash("sha256")
    .update(provider)
    .update("\0")
    .update(JSON.stringify(requestBody))
    .digest("hex");
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseInputTokenCountResult(
  value: unknown,
): ModelGatewayInputTokenCountResult {
  const body =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const inputTokens = body.inputTokens;
  const contextWindowTokens = body.contextWindowTokens;
  const profileId = body.profileId;
  const provider = body.provider;
  const model = body.model;
  const hasValidTokenCounts =
    isNonNegativeSafeInteger(inputTokens) &&
    isPositiveSafeInteger(contextWindowTokens);
  const hasValidModelBinding =
    isNonEmptyString(profileId) &&
    isNonEmptyString(provider) &&
    isNonEmptyString(model);
  const hasExpectedSource = body.source === "provider_input_token_count";
  const isValidResponse =
    hasValidTokenCounts && hasValidModelBinding && hasExpectedSource;
  if (!isValidResponse) {
    throw new Error("model_gateway_input_token_count_response_invalid");
  }
  return Object.freeze({
    inputTokens,
    contextWindowTokens,
    profileId,
    provider,
    model,
    source: "provider_input_token_count" as const,
  });
}

function updateInputTokenCountCache(
  cache: InputTokenCountCache | undefined,
  cacheKey: string,
  result: ModelGatewayInputTokenCountResult,
): void {
  if (!cache) {
    return;
  }

  cache.set(cacheKey, result);
  if (cache.size <= INPUT_TOKEN_COUNT_CACHE_MAX_ENTRIES) {
    return;
  }

  const oldestKey = cache.keys().next().value;
  if (typeof oldestKey === "string") {
    cache.delete(oldestKey);
  }
}

// A local llama.cpp server can change its template/tokenizer without changing the request.
function canCacheProviderInputTokenCount(provider: string): boolean {
  return provider !== "llamacpp";
}

export async function countModelGatewayInputTokensWithOptions(
  params: ModelGatewayInputTokenCountParams,
  options: ModelGatewayClientOptions = {},
  cache?: InputTokenCountCache,
): Promise<ModelGatewayInputTokenCountResult | undefined> {
  return withModelIssues(params.onIssue, params.abortSignal,
    (issues) => countWithIssues(params, options, cache, issues));
}

async function countWithIssues(
  params: ModelGatewayInputTokenCountParams,
  options: ModelGatewayClientOptions,
  cache: InputTokenCountCache | undefined,
  issues: import("./model-issues.js").ClientModelIssues,
): Promise<ModelGatewayInputTokenCountResult | undefined> {
  const clientOptions = resolveClientOptions(options);
  const provider = params.provider.trim();
  if (!clientOptions.inputTokenCountProviders.has(provider)) {
    return undefined;
  }
  const projection = projectChatGatewayMessages(params);
  const modelPolicy = params.modelPolicy ?? clientOptions.modelPolicy;
  const requestBody = buildChatGatewayRequestBody(
    params,
    projection,
    modelPolicy,
  );
  const cacheKey = createInputTokenCountCacheKey(provider, requestBody);
  const eligibleCache = canCacheProviderInputTokenCount(provider) ? cache : undefined;
  const cached = eligibleCache?.get(cacheKey);
  if (cached) {
    return cached;
  }
  const requestId = params.debugRequestId?.trim() ?? "";
  const startedAt = Date.now();
  traceDebug("model-gateway.client", "input_tokens.request.start", {
    requestId,
    url: `${clientOptions.baseUrl}/input-tokens`,
    provider,
    modelStep: params.modelStep,
    messageCount: projection.messages.length,
  });
  const diagnostics = new InputTokenCountDiagnostics("model-gateway.client", requestBody);
  diagnostics.setProvider(provider);
  let statusCode: number | undefined;
  let result: ModelGatewayInputTokenCountResult;
  try {
    diagnostics.setPhase("bridge_fetch");
    const response = await fetchModelGatewayResponse(`${clientOptions.baseUrl}/input-tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      signal: params.abortSignal,
      body: JSON.stringify(requestBody),
    }, params.abortSignal, { preserveErrorIdentity: true });
    params.abortSignal.throwIfAborted();
    statusCode = response.status;
    issues.readHeader(response);
    diagnostics.setPhase("bridge_response");
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      params.abortSignal.throwIfAborted();
      const error = new Error(
        `bridge_input_token_count_failed:${response.status}:${toolMediaSafeMessage(errorText || "empty error body", projection.messages)}`,
      );
      throw issues.bindFailure(attachModelGatewayHttpUserMessage(
        error, response.status, response.headers.get(PROVIDER_USER_ERROR_HEADER),
        permitsModelContentTrace(params.modelStep, params.messages),
      ));
    }
    diagnostics.setPhase("bridge_parse");
    result = parseInputTokenCountResult(
      await response.json().catch(() => undefined),
    );
    if (result.provider !== provider) {
      throw new Error("model_gateway_input_token_count_provider_mismatch");
    }
  } catch (error) {
    diagnostics.failed({ kind: "exception", error, statusCode, aborted: params.abortSignal.aborted });
    throw error;
  }
  traceDebug("model-gateway.client", "input_tokens.request.completed", {
    requestId,
    provider: result.provider,
    profileId: result.profileId,
    model: result.model,
    inputTokens: result.inputTokens,
    durationMs: Date.now() - startedAt,
  });
  updateInputTokenCountCache(eligibleCache, cacheKey, result);
  return result;
}

import { localReasoningInstructions } from "../../policy/local-reasoning-instructions.js";
import { validateModelGatewayMessages } from "../../protocol/message-contract.js";
import { resolveModelInvocation } from "../../policy/invocation-policy.js";
import {
  projectOllamaFormat,
  resolveModelGatewayFormat,
  type OllamaFormatProjection,
  type OllamaSchemaProjectionDiagnostic,
} from "../../structured-output/projection.js";
import type {
  ModelGatewayFormat,
  ModelGatewayRequest,
  ResolvedModelInvocation,
} from "../../types.js";
import {
  buildOllamaOptions,
  deriveOllamaNumPredict,
  resolveOllamaKeepAlive,
} from "./generation-options.js";
import {
  prependInstructionMessages,
  resolveOllamaRawUserContent,
  toOllamaMessage,
} from "./message-projection.js";
import { resolveOllamaChatThinking, resolveOllamaRawThinking } from "./structured-repair.js";
import type { ResolvedModelParameters } from "../../../shared/model-parameters.js";
import { resolveOllamaComputedParameters } from "./computed-parameters.js";

export { readOptionalPositiveIntEnv } from "./generation-options.js";

export type OllamaPayloadBuildOptions = Readonly<{
  onParameterResolution?: (parameters: ResolvedModelParameters) => void;
  onFormatProjection?: (
    diagnostics: readonly OllamaSchemaProjectionDiagnostic[],
  ) => void;
}>;

export function resolveFormat(
  requestBody: ModelGatewayRequest,
  fallbackFormat?: ModelGatewayFormat,
): ModelGatewayFormat | undefined {
  return resolveFormatProjection(requestBody, fallbackFormat).format;
}

export function resolveFormatProjection(
  requestBody: ModelGatewayRequest,
  fallbackFormat?: ModelGatewayFormat,
): OllamaFormatProjection {
  return projectOllamaFormat(
    resolveModelGatewayFormat(requestBody.format, fallbackFormat),
  );
}

type OllamaEndpoint = "chat" | "raw";

/** Resolve late parameter dependencies using the same projected messages that determine num_predict. */
function prepareOllamaPayload(
  requestBody: ModelGatewayRequest, invocation: ResolvedModelInvocation, endpoint: OllamaEndpoint,
) {
  if (endpoint === "chat") validateModelGatewayMessages(requestBody.messages);
  const baseMessages = endpoint === "raw"
    ? [{ role: "user", content: resolveOllamaRawUserContent(requestBody) }]
    : projectOllamaChatMessages(requestBody);
  const format = resolveFormatProjection(requestBody, invocation.format);
  const requestedThinking = endpoint === "raw" ? resolveOllamaRawThinking(invocation) : resolveOllamaChatThinking({
    requestedThinking: invocation.think,
    structuredOutputRepair: requestBody.structuredOutputRepair,
    projectedFormat: format.format,
    canDisableThinking: invocation.parameters?.canDisableThinking ?? (invocation.parameters?.controls.reasoning_effort ? false : undefined),
  });

  function candidate(guidance: boolean) {
    const instructions = localReasoningInstructions(invocation, guidance);
    const payload: Record<string, unknown> = {
      model: invocation.model,
      messages: prependInstructionMessages({ messages: baseMessages, instructions }),
      stream: true, keep_alive: resolveOllamaKeepAlive(invocation),
      ...(format.format === undefined ? {} : { format: format.format }),
    };
    const derivedNumPredict = deriveOllamaNumPredict({ payload, invocation });
    const parameters = resolveOllamaComputedParameters(requestBody, invocation, derivedNumPredict);
    const effort = parameters?.fields.reasoning_effort;
    const thinking = effort?.omitted && effort.warnings.length ? undefined : requestedThinking;
    if (thinking !== undefined) payload.think = thinking;
    return { payload, parameters, derivedNumPredict, thinking, instructions, format };
  }

  const original = candidate(false);
  if (!original.thinking || original.thinking === "none") return original;
  const guided = candidate(true);
  // Preserve the original native mode if extra prompt tokens invalidate its configured output-cap dependency.
  return guided.thinking === original.thinking ? guided : original;
}

function projectOllamaChatMessages(requestBody: ModelGatewayRequest): unknown[] {
  if (Array.isArray(requestBody.messages) && requestBody.messages.length > 0)
    return requestBody.messages.map(toOllamaMessage);
  return [{ role: "user", content: requestBody.text || "" }];
}

export function projectOllamaEstimateInstructions(
  requestBody: ModelGatewayRequest, invocation: ResolvedModelInvocation,
): string[] {
  if (invocation.think === undefined || invocation.think === "none") return localReasoningInstructions(invocation, false);
  return prepareOllamaPayload(requestBody, invocation, "chat").instructions;
}

function buildOllamaEndpointPayload(
  requestBody: ModelGatewayRequest, endpoint: OllamaEndpoint, options: OllamaPayloadBuildOptions,
): Record<string, unknown> {
  const invocation = resolveModelInvocation(requestBody);
  const { payload, parameters, derivedNumPredict, format } = prepareOllamaPayload(requestBody, invocation, endpoint);
  if (format.diagnostics.length > 0) options.onFormatProjection?.(format.diagnostics);
  if (parameters) options.onParameterResolution?.(parameters);
  payload.options = buildOllamaOptions({
    baseOptions: invocation.profile.options, generation: invocation.profile.generation,
    contextWindowTokens: invocation.profile.contextWindowTokens, derivedNumPredict, parameters,
  });
  return payload;
}

export function buildOllamaPayload(
  requestBody: ModelGatewayRequest, payloadOptions: OllamaPayloadBuildOptions = {},
): Record<string, unknown> {
  return buildOllamaEndpointPayload(requestBody, "chat", payloadOptions);
}

export function buildOllamaRawPayload(
  requestBody: ModelGatewayRequest, payloadOptions: OllamaPayloadBuildOptions = {},
): Record<string, unknown> {
  return buildOllamaEndpointPayload(requestBody, "raw", payloadOptions);
}

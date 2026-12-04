import { isPlainObject, resolveModelGatewayFormat } from "../../structured-output/format-contract.js";
import { projectAnthropicFormat, type AnthropicFormatProjection } from "../../structured-output/projection.js";
import type { ModelGatewayFormat, ModelGatewayRequest, ResolvedModelInvocation } from "../../types.js";
import { projectResolvedModelParameters } from "../parameter-projection.js";
import { projectAnthropicMessages } from "./message-projection.js";
import { applyAnthropicPromptCacheBreakpoints, resolveAnthropicPromptCache } from "./prompt-cache.js";
import type { AnthropicStrictToolRefusals } from "./strict-tool-refusals.js";
import { layoutAnthropicSystemMessages } from "./system-message-layout.js";

const ANTHROPIC_REASONING_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);

export type AnthropicPayloadBuildOptions = Readonly<{
  onFormatProjection?: (projection: AnthropicFormatProjection) => void;
  /** False sends the output tool without provider enforcement, and never as an enforced response format. */
  strictTools?: false;
  strictToolRefusals?: AnthropicStrictToolRefusals;
}>;

export type AnthropicOutputTool = Readonly<{ name: string; input_schema: Record<string, unknown>; strict?: boolean }>;

type AnthropicPayloadInput = Readonly<{
  requestBody: ModelGatewayRequest;
  invocation: ResolvedModelInvocation;
}>;

/** Efforts the API rejects (`none`, `minimal`) leave the provider default in place. */
function resolveAnthropicEffort(invocation: ResolvedModelInvocation): string | undefined {
  const effort = invocation.think;
  return effort !== undefined && ANTHROPIC_REASONING_EFFORTS.has(effort) ? effort : undefined;
}

function projectionInstructions(projection: AnthropicFormatProjection): readonly string[] {
  return projection.transport === "text" ? [] : projection.instructions;
}

function outputConfig(
  effort: string | undefined, projection: AnthropicFormatProjection,
): Record<string, unknown> | undefined {
  const format = projection.transport === "json_output"
    ? { format: { type: "json_schema", schema: projection.schema } } : {};
  const config = { ...(effort === undefined ? {} : { effort }), ...format };
  return Object.keys(config).length === 0 ? undefined : config;
}

function outputTools(projection: AnthropicFormatProjection): readonly Record<string, unknown>[] | undefined {
  if (projection.transport !== "tool") return undefined;
  return [{
    name: projection.toolName,
    ...(projection.description === undefined ? {} : { description: projection.description }),
    input_schema: projection.schema,
    ...(projection.enforcement.strict ? { strict: true } : {}),
  }];
}

/**
 * Enforcement is withheld on request and for a definition the provider already
 * refused: a refused response subset is passed over for the next one offered,
 * and a refused tool definition stays unenforced.
 */
function projectOutputFormat(
  format: ModelGatewayFormat | undefined, options: AnthropicPayloadBuildOptions,
): AnthropicFormatProjection {
  const unenforced = projectAnthropicFormat(format, { strictTools: false });
  if (options.strictTools === false || unenforced.transport !== "tool") return unenforced;
  const refusals = options.strictToolRefusals;
  const enforced = projectAnthropicFormat(format, {
    isRefusedResponseSchema: (schema) => refusals?.has(unenforced.toolName, schema) === true,
  });
  if (enforced.transport === "json_output") return enforced;
  return refusals?.has(unenforced.toolName, unenforced.schema) ? unenforced : enforced;
}

/**
 * The carrier holds one result, so the provider may return at most one call.
 * The choice stays `auto`: most supported models reject a forced one.
 */
function singleCallToolChoice(): Record<string, unknown> {
  return { type: "auto", disable_parallel_tool_use: true };
}

/**
 * Sampling controls are not accepted by the supported models and are never
 * written; `max_tokens` is added afterwards from the measured envelope.
 */
export function buildAnthropicMessagesPayload(
  { requestBody, invocation }: AnthropicPayloadInput,
  options: AnthropicPayloadBuildOptions = {},
): Record<string, unknown> {
  const projection = projectOutputFormat(resolveModelGatewayFormat(requestBody.format, invocation.format), options);
  options.onFormatProjection?.(projection);
  const promptCache = resolveAnthropicPromptCache(requestBody, invocation.profile);
  const messageProjection = projectAnthropicMessages(requestBody, promptCache?.boundaryBeforeMessageIndex);
  const layout = layoutAnthropicSystemMessages(
    messageProjection.messages,
    [...(invocation.instructions ?? []), ...projectionInstructions(projection)],
  );
  const config = outputConfig(resolveAnthropicEffort(invocation), projection);
  const tools = outputTools(projection);
  const payload: Record<string, unknown> = {
    model: invocation.model,
    ...(layout.system.length > 0 ? { system: layout.system } : {}),
    messages: layout.messages,
    // Summaries keep bytes flowing while the model thinks; omitted thinking would stall the stream.
    thinking: { type: "adaptive", display: "summarized" },
    ...(config ? { output_config: config } : {}),
    ...(tools ? { tools, tool_choice: singleCallToolChoice() } : {}),
    stream: true,
  };
  projectResolvedModelParameters(payload, invocation.profile.provider, invocation.parameters);
  if (promptCache) applyAnthropicPromptCacheBreakpoints(payload, messageProjection.cacheBoundaryBlock);
  return payload;
}

/** The count endpoint takes the same envelope without generation-only fields. */
export function buildAnthropicInputTokenCountPayload(
  input: AnthropicPayloadInput, strictToolRefusals?: AnthropicStrictToolRefusals,
): Record<string, unknown> {
  const payload = { ...buildAnthropicMessagesPayload(input, strictToolRefusals ? { strictToolRefusals } : {}) };
  delete payload.stream;
  delete payload.max_tokens;
  return payload;
}

/** The only tool this adapter ever declares is the structured-output carrier. */
export function resolveAnthropicOutputTool(payload: Record<string, unknown>): AnthropicOutputTool | undefined {
  if (!Array.isArray(payload.tools) || payload.tools.length !== 1) return undefined;
  const tool: unknown = payload.tools[0];
  if (!isPlainObject(tool) || typeof tool.name !== "string" || !isPlainObject(tool.input_schema)) return undefined;
  return { name: tool.name, input_schema: tool.input_schema, ...(tool.strict === true ? { strict: true } : {}) };
}

/** The schema the provider was asked to enforce as the response format, when the payload carries one. */
export function resolveAnthropicResponseFormatSchema(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const format = isPlainObject(payload.output_config) ? payload.output_config.format : undefined;
  return isPlainObject(format) && isPlainObject(format.schema) ? format.schema : undefined;
}

/** The provider was asked to enforce the result: an enforced tool or an enforced response format. */
export function requestsAnthropicOutputEnforcement(payload: Record<string, unknown>): boolean {
  if (resolveAnthropicOutputTool(payload)?.strict === true) return true;
  return resolveAnthropicResponseFormatSchema(payload) !== undefined;
}

export function resolveAnthropicToolOutputName(payload: Record<string, unknown>): string | undefined {
  return resolveAnthropicOutputTool(payload)?.name;
}

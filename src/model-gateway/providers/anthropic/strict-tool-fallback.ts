import { traceDebug } from "../../../runtime/observability/debug-logger.js";
import { ModelProviderContextWindowExceededError } from "../../observability/context-window-guard.js";
import { createProviderTraceContext } from "../../observability/provider-trace-context.js";
import type {
  ModelProviderInvocationError,
  ModelProviderInvocationParams,
  ModelProviderInvocationResult,
} from "../contracts.js";
import { estimateProviderEnvelopeInputTokens } from "../envelope-budget.js";
import {
  buildAnthropicMessagesPayload, requestsAnthropicOutputEnforcement, resolveAnthropicOutputTool,
  resolveAnthropicResponseFormatSchema,
} from "./payload.js";
import type { AnthropicStrictToolRefusals } from "./strict-tool-refusals.js";

const PROVIDER_REFUSED_REQUEST_STATUS = 400;
const REFUSAL_PREVIEW_LENGTH = 300;
const ANTHROPIC_MIN_OUTPUT_TOKENS = 1;

type SendAnthropicPayload = (payload: Record<string, unknown>) => Promise<ModelProviderInvocationResult>;

/** The provider refused a request that asked it to enforce the schema (tool or response format), before generating anything. */
export function isStrictToolRefusal(
  result: ModelProviderInvocationResult, payload: Record<string, unknown>,
): result is ModelProviderInvocationError {
  if (result.kind !== "error" || result.statusCode !== PROVIDER_REFUSED_REQUEST_STATUS) return false;
  return requestsAnthropicOutputEnforcement(payload);
}

/**
 * The allowance was computed for the enforced envelope, and the provider's
 * token count is bound to that envelope alone. The unenforced one is larger by
 * the constraints it restores, so it gets the same allowance minus that
 * growth, measured with the runtime estimator. It never gets more.
 */
function resolveUnenforcedOutputAllowance(
  params: ModelProviderInvocationParams,
  enforced: Record<string, unknown>,
  unenforced: Record<string, unknown>,
): number {
  const tokenEstimation = params.invocation.profile.context.tokenEstimation;
  const envelopeGrowth = estimateProviderEnvelopeInputTokens(unenforced, tokenEstimation)
    - estimateProviderEnvelopeInputTokens(enforced, tokenEstimation);
  const allowance = Number(enforced.max_tokens) - Math.max(0, envelopeGrowth);
  // Never overdraw the remaining context to send the unenforced request.
  if (!(allowance >= ANTHROPIC_MIN_OUTPUT_TOKENS)) throw new ModelProviderContextWindowExceededError();
  return allowance;
}

/**
 * Resends a refused request once without enforcement. The provider's compile
 * limit cannot be computed before a request, so its refusal is the only signal
 * that a schema is over it. The refused definition, a tool's schema or the
 * response subset that was sent, is remembered only when the unenforced
 * request is accepted: one that fails both ways was refused for another
 * reason, and that second failure is what the caller receives.
 */
export async function resendWithoutStrictTool(
  params: ModelProviderInvocationParams,
  refused: Readonly<{ payload: Record<string, unknown>; result: ModelProviderInvocationError }>,
  send: SendAnthropicPayload,
  refusals: AnthropicStrictToolRefusals,
): Promise<ModelProviderInvocationResult> {
  const payload = buildAnthropicMessagesPayload(params, { strictTools: false });
  payload.max_tokens = resolveUnenforcedOutputAllowance(params, refused.payload, payload);
  const result = await send(payload);
  const tool = resolveAnthropicOutputTool(payload);
  const refusedResponseSchema = resolveAnthropicResponseFormatSchema(refused.payload);
  const acceptedUnenforced = result.kind !== "error";
  if (acceptedUnenforced && tool) refusals.remember(tool.name, refusedResponseSchema ?? tool.input_schema);
  traceDebug("model-gateway.server", "anthropic.strict_tool.refused", {
    ...createProviderTraceContext(params),
    toolName: tool?.name ?? "",
    refusedCarrier: refusedResponseSchema ? "json_output" : "tool",
    refusalStatusCode: refused.result.statusCode,
    refusalPreview: refused.result.message.slice(0, REFUSAL_PREVIEW_LENGTH),
    unenforcedOutcome: acceptedUnenforced ? "accepted" : "failed",
    enforcementWithheldFromNowOn: acceptedUnenforced,
  });
  return result;
}

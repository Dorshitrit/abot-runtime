import { MODEL_STEPS } from "../../shared/model-steps.js";
import type { ModelGatewayRequest, ModelProfile } from "../types.js";

/**
 * Provider types whose adapter translates the request's cache boundary into
 * provider breakpoints. This is the single place a provider joins the feature.
 */
const PROMPT_CACHE_BOUNDARY_PROVIDERS: ReadonlySet<string> = new Set(["openai", "anthropic"]);

type PromptCacheProfile = Pick<ModelProfile, "provider" | "options">;

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function supportsPromptCacheBoundary(provider: string): boolean {
  return PROMPT_CACHE_BOUNDARY_PROVIDERS.has(provider);
}

/** An explicit operator declaration of support; model names are not capabilities. */
export function isPromptCacheOptionEnabled(options: Readonly<Record<string, unknown>>): boolean {
  const configured = readRecord(options.prompt_cache_options);
  return configured?.mode === "implicit" && Object.keys(configured).length === 1;
}

/** Only the execution decision step is assembled with a stable, cacheable prefix. */
export function usesPromptCacheBoundary(
  request: Pick<ModelGatewayRequest, "modelStep">,
  profile: PromptCacheProfile,
): boolean {
  if (request.modelStep !== MODEL_STEPS.EXECUTION_DECISION) return false;
  if (!supportsPromptCacheBoundary(profile.provider)) return false;
  return isPromptCacheOptionEnabled(profile.options);
}

/** The exclusive message index that ends the cacheable prefix, when it is usable. */
export function resolvePromptCacheBoundary(
  request: ModelGatewayRequest,
  profile: PromptCacheProfile,
): number | undefined {
  if (!usesPromptCacheBoundary(request, profile)) return undefined;
  const index = request.promptCacheBoundaryBeforeMessageIndex;
  if (typeof index !== "number" || !Number.isSafeInteger(index)) return undefined;
  if (!Array.isArray(request.messages) || index <= 0 || index >= request.messages.length) return undefined;
  return index;
}

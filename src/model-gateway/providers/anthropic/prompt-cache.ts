import { resolvePromptCacheBoundary, usesPromptCacheBoundary } from "../../policy/prompt-cache-policy.js";
import { isPlainObject } from "../../structured-output/format-contract.js";
import type { ModelGatewayRequest, ModelProfile } from "../../types.js";
import type { AnthropicContentBlock } from "./tool-history.js";

const EPHEMERAL_BREAKPOINT = Object.freeze({ type: "ephemeral" });

export type AnthropicPromptCache = Readonly<{
  /** Exclusive canonical message index; absent when the runtime boundary is unusable. */
  boundaryBeforeMessageIndex?: number;
}>;

/** Undefined means the request carries no cache breakpoints at all. */
export function resolveAnthropicPromptCache(
  request: ModelGatewayRequest,
  profile: Pick<ModelProfile, "provider" | "options">,
): AnthropicPromptCache | undefined {
  if (!usesPromptCacheBoundary(request, profile)) return undefined;
  const boundaryBeforeMessageIndex = resolvePromptCacheBoundary(request, profile);
  return boundaryBeforeMessageIndex === undefined ? {} : { boundaryBeforeMessageIndex };
}

/** The API rejects a breakpoint on an empty text block. */
function canCarryBreakpoint(block: unknown): block is AnthropicContentBlock {
  if (!isPlainObject(block)) return false;
  return block.type !== "text" || (typeof block.text === "string" && block.text.length > 0);
}

function markBreakpoint(block: unknown): void {
  if (canCarryBreakpoint(block)) block.cache_control = EPHEMERAL_BREAKPOINT;
}

function lastEntry(value: unknown): unknown {
  return Array.isArray(value) ? value.at(-1) : undefined;
}

/**
 * The provider caches the rendered prefix up to each breakpoint, in the order
 * tools, system, messages. The tool and system breakpoints stay readable when
 * the conversation changes; the boundary breakpoint advances with it, and an
 * advanced boundary still reads the earlier prefix (live-verified).
 * A breakpoint is metadata only: earlier bytes never depend on its position.
 */
export function applyAnthropicPromptCacheBreakpoints(
  payload: Record<string, unknown>,
  cacheBoundaryBlock: AnthropicContentBlock | undefined,
): void {
  markBreakpoint(lastEntry(payload.tools));
  markBreakpoint(lastEntry(payload.system));
  // A boundary block that the layout replaced is simply not part of the payload.
  markBreakpoint(cacheBoundaryBlock);
}

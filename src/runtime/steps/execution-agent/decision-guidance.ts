import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import {
  resolveRequestWorkerCapabilities,
  type RequestExecutionScope,
} from "../../request/execution-scope.js";
import { buildBatchCapabilityExecutionGuidance } from "../capability-execution-guidance.js";
import { ownsExecutionDecisionControls } from "./capability-controls-partition.js";
import type { ExecutionCapabilityScope } from "./capability-scope.js";

export type ExecutionDecisionGuidance = Readonly<{
  capabilityId: string;
  guidance: string;
}>;

/** Load only the contracts whose operational values this decision will own. */
export async function loadExecutionDecisionGuidance(
  request: RequestExecutionScope,
  scope: ExecutionCapabilityScope,
): Promise<readonly ExecutionDecisionGuidance[]> {
  const provider = resolveRequestWorkerCapabilities(request).provider;
  const entries = await Promise.all(
    scope.capabilities
      .filter(ownsExecutionDecisionControls)
      .map(async ({ capabilityId }) =>
        Object.freeze({
          capabilityId,
          guidance: (
            (await provider.getExecutionGuidance?.(capabilityId)) ?? ""
          ).trim(),
        }),
      ),
  );
  return Object.freeze(entries.filter(({ guidance }) => guidance.length > 0));
}

/** Preserve complete rules, deduplicate shared bodies, and bind applicability. */
export function buildExecutionDecisionGuidanceInstructions(
  capabilities: readonly CapabilityDescriptor[],
  guidance: readonly ExecutionDecisionGuidance[],
): readonly string[] {
  const eligible = new Set(
    capabilities
      .filter(ownsExecutionDecisionControls)
      .map(({ capabilityId }) => capabilityId),
  );
  const entries = guidance
    .filter(({ capabilityId }) => eligible.has(capabilityId))
    .map((entry) => ({ ...entry, slot: "decision" }));
  if (entries.length === 0) return Object.freeze([]);
  return Object.freeze([
    `Use this trusted guidance only to set controls for the listed capabilities. Follow the request and capability contracts. Guidance adds no intent, work, permissions or completion evidence.`,
    ...buildBatchCapabilityExecutionGuidance(
      entries,
      ({ capabilityId, guidance: body }) => [
        `### DECISION CAPABILITY GUIDANCE: ${capabilityId}`,
        body,
        `### END DECISION CAPABILITY GUIDANCE: ${capabilityId}`,
      ],
    ),
  ]);
}

import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";

export type CapabilityAffordance = Pick<CapabilityDescriptor, "capabilityId" | "summary">;

/** The caller scopes the operations. Keep their controls and bindings separate. */
export function projectCapabilityAffordances(
  capabilities: readonly CapabilityDescriptor[],
): readonly CapabilityAffordance[] {
  return Object.freeze(
    capabilities.map(({ capabilityId, summary }) =>
      Object.freeze({ capabilityId, summary }),
    ),
  );
}

import { isOptionalRoleCapabilityIntent } from "../capability-intent.js";
import {
  isRoleCapabilityId,
  type RoleCapabilityBatchEntry,
} from "../contracts.js";
import {
  isExactJsonObjectString,
  isRoleCapabilityDeclaredEffect,
} from "../reducer-primitives.js";

export function hasValidCapabilityInvocation(
  invocation: RoleCapabilityBatchEntry,
): boolean {
  if (!isRoleCapabilityId(invocation.capabilityId)) return false;
  if ((invocation.declaredEffect !== undefined && !isRoleCapabilityDeclaredEffect(invocation.declaredEffect))) return false;
  if (!isOptionalRoleCapabilityIntent(invocation.intent)) return false;
  return isExactJsonObjectString(invocation.controlsJson);
}

export function hasDuplicateOperationIdentities(
  entries: readonly RoleCapabilityBatchEntry[],
): boolean {
  const fingerprintsByCapability = new Map<string, Set<string>>();
  for (const entry of entries) {
    const fingerprint = entry.actionFingerprint;
    if (!fingerprint) continue;
    const fingerprints =
      fingerprintsByCapability.get(entry.capabilityId) ?? new Set<string>();
    if (fingerprints.has(fingerprint)) return true;
    fingerprints.add(fingerprint);
    fingerprintsByCapability.set(entry.capabilityId, fingerprints);
  }
  return false;
}

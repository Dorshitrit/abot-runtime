import { parseCapabilityDiscovery } from "./capability-discovery.js";
import type { DecodedRoleCallCommand } from "./command-decoder.js";
import { exactKeys } from "./reducer-primitives.js";
import { parseRoleCallWorkerCapabilityScope } from "./worker-capability-scope.js";

export function decodeCapabilityScopeCommand(input: Record<string, unknown>): DecodedRoleCallCommand {
  const invalid = { ok: false, code: "invalid_command" } as const;
  const keys = ["authority", "type", "callId", "invocationAttempt", "mode", "catalogGroupIds"];
  const { mode, callId, invocationAttempt, catalogGroupIds } = input;
  if (input.authority !== "active_role" || typeof callId !== "string") return invalid;
  if (typeof invocationAttempt !== "number" || !Number.isInteger(invocationAttempt)) return invalid;
  const identity = { authority: "active_role", type: "update_capability_scope", callId, invocationAttempt } as const;
  const scope = parseRoleCallWorkerCapabilityScope({ catalogGroupIds });
  if (mode === "open" || mode === "extend") {
    if (!scope || !exactKeys(input, keys)) return invalid;
    return { ok: true, value: { ...identity, mode, catalogGroupIds: scope.catalogGroupIds } };
  }
  if ((mode !== "discover" && mode !== "retain") || !exactKeys(input, [...keys, "discovery"])) return invalid;
  const discovery = parseCapabilityDiscovery(input.discovery);
  if (!discovery || discovery.selectionPending || discovery.lastMiss) return invalid;
  if (!Array.isArray(catalogGroupIds)) return invalid;
  if (mode === "retain") {
    if (catalogGroupIds.length) return invalid;
    return { ok: true, value: { ...identity, mode, discovery, catalogGroupIds: [] } };
  }
  if (discovery.capabilityIds.length === 0 && catalogGroupIds.length !== 0) return invalid;
  if (discovery.capabilityIds.length > 0 && !scope) return invalid;
  return { ok: true, value: { ...identity, mode, discovery, catalogGroupIds: scope?.catalogGroupIds ?? [] } };
}

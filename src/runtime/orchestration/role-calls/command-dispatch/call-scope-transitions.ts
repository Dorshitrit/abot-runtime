import { resetRoleCapabilitySelectionSupervisionState } from "../capability-selection-supervision.js";
import { applyToolSearchResult } from "../capability-discovery.js";
import type {
  EstablishRoleCallWorkingDirectoryCommand,
  RoleCallFrame,
  RoleCallPolicy,
  RoleCallState,
  RoleCallTransitionResult,
  RoleCallWorkerCapabilityScope,
  UpdateRoleCapabilityScopeCommand,
} from "../contracts.js";
import { commit, reject } from "../reducer-primitives.js";
import { parseRoleCallWorkerCapabilityScope } from "../worker-capability-scope.js";
import { normalizeEstablishedRoleCallWorkingDirectory } from "../working-directory.js";
import { findActiveCapabilityCaller } from "./active-capability-caller.js";
import { replaceCall } from "./call-frame-state.js";

export function establishWorkingDirectory(
  state: RoleCallState,
  command: EstablishRoleCallWorkingDirectoryCommand,
  policy: RoleCallPolicy,
): RoleCallTransitionResult {
  const { callId, invocationAttempt, workingDirectory } = command;
  const call = findActiveCapabilityCaller({ state, policy, callId });
  if (!canEstablishWorkingDirectory(call, invocationAttempt)) {
    return reject(state, "working_directory_establishment_invalid");
  }
  const normalized =
    normalizeEstablishedRoleCallWorkingDirectory(workingDirectory);
  if (!normalized) {
    return reject(state, "working_directory_establishment_invalid");
  }
  return commit(
    {
      ...state,
      capabilitySelectionSupervision:
        resetRoleCapabilitySelectionSupervisionState(),
      calls: replaceCall(state.calls, {
        ...call,
        workingDirectory: normalized,
      }),
    },
    { type: "working_directory_established", callId },
  );
}

export function updateCapabilityScope(
  state: RoleCallState,
  command: UpdateRoleCapabilityScopeCommand,
  policy: RoleCallPolicy,
): RoleCallTransitionResult {
  const { callId, invocationAttempt, mode, catalogGroupIds } = command;
  const call = findActiveCapabilityCaller({ state, policy, callId });
  if (!call) {
    return reject(state, "capability_caller_invalid");
  }
  if (call.activationCount !== invocationAttempt) {
    return reject(state, "capability_invocation_mismatch");
  }

  if (mode === "retain") {
    const offer = call.capabilityDiscovery;
    const selection = command.discovery;
    if (!offer?.selectionPending || !selection || selection.query !== offer.query ||
        selection.capabilityIds.some(id => !offer.capabilityIds.includes(id))) {
      return reject(state, "capability_scope_update_invalid");
    }
    return commit({
      ...state,
      calls: replaceCall(state.calls, { ...call, capabilityDiscovery: selection }),
    }, { type: "capability_scope_updated", mode, callId, catalogGroupIds: call.workerCapabilityScope?.catalogGroupIds ?? [] });
  }
  if (mode === "discover" && call.parentCallId !== null) {
    return reject(state, "capability_scope_update_invalid");
  }
  const nextScope = mode === "discover"
    ? mergeDiscoveredGroups(call.workerCapabilityScope, catalogGroupIds)
    : resolveCapabilityScopeUpdate(mode, call.workerCapabilityScope, catalogGroupIds);
  if (!nextScope && (mode !== "discover" || catalogGroupIds.length > 0)) {
    return reject(state, "capability_scope_update_invalid");
  }

  return commit(
    {
      ...state,
      capabilitySelectionSupervision:
        resetRoleCapabilitySelectionSupervisionState(),
      calls: replaceCall(state.calls, {
        ...call,
        ...(nextScope ? { workerCapabilityScope: nextScope } : {}),
        ...(command.discovery ? { capabilityDiscovery: applyToolSearchResult(
          call.capabilityDiscovery, command.discovery, call.activationCount + 1,
        ) } : {}),
        activationCount: call.activationCount + 1,
      }),
    },
    {
      type: "capability_scope_updated",
      callId,
      mode,
      catalogGroupIds: nextScope?.catalogGroupIds ?? [],
    },
  );
}

function canEstablishWorkingDirectory(
  call: RoleCallFrame | undefined,
  invocationAttempt: number,
): call is RoleCallFrame {
  if (!call) return false;
  if (call.activationCount !== invocationAttempt) return false;
  return call.workingDirectory === undefined;
}

function resolveCapabilityScopeUpdate(
  mode: "open" | "extend",
  currentScope: RoleCallWorkerCapabilityScope | undefined,
  groups: readonly string[],
): RoleCallWorkerCapabilityScope | undefined {
  const requestedScope = parseRoleCallWorkerCapabilityScope({ catalogGroupIds: groups });
  if (!requestedScope) return undefined;
  if (mode === "open" && currentScope !== undefined) return undefined;
  if (mode === "open") return requestedScope;
  if (!currentScope) return undefined;
  if (hasOverlappingCapabilityCatalogGroups(currentScope, requestedScope)) {
    return undefined;
  }
  return parseRoleCallWorkerCapabilityScope({
    catalogGroupIds: [
      ...currentScope.catalogGroupIds,
      ...requestedScope.catalogGroupIds,
    ],
  });
}

function hasOverlappingCapabilityCatalogGroups(
  currentScope: RoleCallWorkerCapabilityScope,
  requestedScope: RoleCallWorkerCapabilityScope,
): boolean {
  return requestedScope.catalogGroupIds.some((groupId) =>
    currentScope.catalogGroupIds.includes(groupId),
  );
}

function mergeDiscoveredGroups(scope: RoleCallWorkerCapabilityScope | undefined, groups: readonly string[]) {
  if (!groups.length) return scope;
  return parseRoleCallWorkerCapabilityScope({
    catalogGroupIds: [...new Set([...(scope?.catalogGroupIds ?? []), ...groups])],
  });
}

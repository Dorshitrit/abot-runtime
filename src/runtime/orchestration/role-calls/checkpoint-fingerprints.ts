import { visibleStoredReceipt } from "./legacy-result-receipt.js";
import { seal } from "./reducer-primitives.js";
import type { RoleCallState, RoleCapabilityExecution } from "./contracts.js";

// Old compaction source fingerprints cover the original serialized receipt.
// Never copy this metadata to a live execution, a tool decision or a model view.
const originals = new WeakMap<RoleCapabilityExecution, RoleCapabilityExecution & { observedEffect: string }>();

export function storedExactResult(execution: RoleCapabilityExecution) {
  return (originals.get(execution) ?? execution).exactResult;
}

export function legacyExecutionFingerprintFields(execution: RoleCapabilityExecution) {
  const original = originals.get(execution);
  return original ? { observedEffect: original.observedEffect } : {};
}

/** A second approval must retain the first restore's exact source identity. */
export function captureCheckpointReceipts(state: RoleCallState): RoleCallState {
  if (!state.capabilityExecutions.some(row => originals.has(row))) return state;
  return Object.freeze({
    ...state,
    capabilityExecutions: Object.freeze(state.capabilityExecutions.map(row => originals.get(row) ?? row)),
  });
}

function validLegacyReceipt(row: RoleCapabilityExecution, value: unknown): value is string {
  if (row.outcome === "succeeded") {
    if (value === "none") return row.declaredEffect === undefined;
    return (value === "observation" || value === "mutation") &&
      (!row.declaredEffect || row.declaredEffect === "mixed" || row.declaredEffect === value);
  }
  return value === "none" || value === "indeterminate" || value === "observation" ||
    (value === "mutation" && row.declaredEffect !== "observation");
}

/** Legacy approvals used cumulative supervision, even if no reset occurred. */
export function restoreCheckpointReceipts(state: RoleCallState): {
  state: RoleCallState;
  previousResets?: ReadonlySet<string>;
} {
  if (!state.capabilityExecutions.some(row => Object.hasOwn(row, "observedEffect"))) return { state };
  // Only the old writer included the field on pending admissions. A second park
  // has current supervision and retains legacy fields on old receipts alone.
  const legacy = state.capabilityExecutions.some(row =>
    row.status === "running" && Object.hasOwn(row, "observedEffect"));
  const previousResets = new Set<string>();
  const capabilityExecutions = state.capabilityExecutions.map(row => {
    if (!("observedEffect" in row)) {
      if (legacy) throw new Error("role_call_checkpoint_state_invalid");
      return row;
    }
    const { observedEffect, ...execution } = row;
    if (execution.status === "running") {
      if (observedEffect !== null) throw new Error("role_call_checkpoint_state_invalid");
    } else {
      if (!validLegacyReceipt(execution, observedEffect)) throw new Error("role_call_checkpoint_state_invalid");
      originals.set(execution, seal({ ...row, observedEffect }));
      const visible = visibleStoredReceipt({ observedEffect, outcome: row.outcome, adapterResult: row.exactResult });
      if (visible.adapterResult !== row.exactResult) execution.exactResult = visible.adapterResult;
      if (legacy && execution.outcome === "succeeded" && observedEffect === "mutation")
        previousResets.add(execution.executionId);
    }
    return execution;
  });
  return { state: { ...state, capabilityExecutions }, ...(legacy ? { previousResets } : {}) };
}

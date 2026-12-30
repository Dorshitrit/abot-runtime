import { isDeepStrictEqual } from "node:util";
import { prepareDirectWorkerRepair, type DirectWorkerRepair } from "./direct-repair.js";
import { readSuperWorkerCompactionSidecar } from "../../context/super-worker-compaction-sidecar.js";
import {
  partitionWorkerCapabilityControlsSchema,
  validateWorkerCapabilityControls,
  workerCapabilityContextCompactionScopeId,
  type WorkerCapabilityControls,
} from "../../orchestration/worker-capabilities/index.js";
import type { PreparedWorkerCapabilitySelection, WorkerDecisionInputOptions, WorkerDecisionInputRequest } from "./input/types.js";
import type { WorkerDecisionValidationIssue } from "./contracts.js";
import { readWorkerDecisionRecord, validateExactWorkerDecisionKeys } from "./parser/decision-shape-validation.js";
import { createWorkerDecisionIssue, type DecisionValidationContext } from "./parser/validation-contract.js";

/** Shared by selection and Controls until this decision ends. */
export function createWorkerRepairWindow() {
  const seen = new Set<string>();
  const closed = new Set<string>();
  return {
    isClosed: (executionId: string) => closed.has(executionId),
    recordUnchanged(executionId: string, changes: Record<string, unknown>) {
      // Each non-null field already equals its original. Compare the submitted
      // fields and nulls without retaining controls, assessments or their order.
      const fields = Object.keys(changes).sort().map(key => [key, changes[key] === null]);
      const signature = JSON.stringify([executionId, fields]);
      if (seen.has(signature)) closed.add(executionId);
      seen.add(signature);
      return closed.has(executionId);
    },
  };
}

/** Invocation-local. Only IDs enter the output schema. No new evidence is persisted. */
export type WorkerControlRepair = Readonly<{
  capabilityId: string;
  executionIds: readonly string[];
  direct?: DirectWorkerRepair;
  recordUnchanged?: (executionId: string, changes: Record<string, unknown>) => boolean;
  resolve: (executionId: string) => WorkerCapabilityControls | undefined;
}>;

export function prepareWorkerControlRepair(
  options: WorkerDecisionInputOptions,
  selection: PreparedWorkerCapabilitySelection,
  store: WorkerDecisionInputRequest["contextCompactionStore"],
): WorkerControlRepair | undefined {
  const direct = prepareDirectWorkerRepair(options, selection);
  const pending = selection.pendingCapabilitySelection ?? direct?.selection;
  const source = options.capabilitySource;
  if (!pending || !source || pending.authoringObjective) return;
  const capability = selection.capabilities.find(item => item.capabilityId === pending.capabilityId);
  if (!capability || capability.requiresPayloadAuthoringObjective) return;
  const view = options.requestToolResults;
  const binding = readSuperWorkerCompactionSidecar(view);
  const { callId } = options.call;
  if (!binding || binding.head !== source.head || binding.callId !== callId) return;
  if (view.sourceRevision !== source.head.revision || options.call.roleId !== "worker") return;

  const partition = partitionWorkerCapabilityControlsSchema(capability.controls, capability.selectionControlIds);
  if (!partition.ok) return;
  const { selectionControlIds, remainingSchema } = partition.value;
  const fields = Object.keys(remainingSchema.properties);
  if (fields.length < 2) return; // Nothing to reuse when replacing the only input.
  const scope = workerCapabilityContextCompactionScopeId(callId);
  const covered = () => new Set(store?.get(scope)?.sourceDigests.map(item => item.sourceRef));
  const compacted = covered();
  const candidates = new Map<string, WorkerCapabilityControls>();
  const unavailable: WorkerCapabilityControls[] = [];
  const { repairControlIds } = capability;
  const reusedFields = repairControlIds
    ? fields.filter(key => !repairControlIds.includes(key))
    : [];
  for (const row of view.results) {
    if (row.callId !== callId || row.capabilityId !== pending.capabilityId) continue;
    if (row.adapterResult?.status !== "executed") continue;
    const withheld = row.adapterResult.kind === "registered_tool_execution_result_v1" &&
      row.adapterResult.result.data?.controlRepair === "unavailable";
    if (!withheld && (row.outcome !== "failed" || compacted.has(row.executionId) ||
        (direct && row.executionId !== direct.executionId))) continue;
    const action = row.acceptedAction;
    if (!action) continue;
    if (action.executionId !== row.executionId || action.capabilityId !== pending.capabilityId) continue;
    if (!validateWorkerCapabilityControls(capability.controls, action.controls).ok) continue;
    if (!selectionControlIds.every(key => isDeepStrictEqual(action.controls[key], pending.selectionControls?.[key]))) continue;
    if (withheld) {
      if (reusedFields.some(key => Object.hasOwn(action.controls, key))) unavailable.push(action.controls);
      continue;
    }
    const remaining = Object.fromEntries(fields.filter(key => Object.hasOwn(action.controls, key))
      .map(key => [key, action.controls[key]]));
    if (Object.keys(remaining).length) candidates.set(row.executionId, Object.freeze(remaining));
  }
  // A different repair field cannot make the same fixed inputs safe to
  // replay. Include compacted results and avoid assuming order in a batch.
  for (const [id, controls] of candidates) {
    if (unavailable.some(blocked => reusedFields.every(key => isDeepStrictEqual(controls[key], blocked[key])))) {
      candidates.delete(id);
    }
  }
  const window = options.repairWindow;
  if (window) {
    for (const id of candidates.keys()) if (window.isClosed(id)) candidates.delete(id);
  }
  if (!candidates.size) return;
  return Object.freeze({
    capabilityId: pending.capabilityId,
    executionIds: Object.freeze([...candidates.keys()]),
    ...(direct ? { direct } : {}),
    recordUnchanged: window?.recordUnchanged,
    resolve(executionId: string) {
      if (window?.isClosed(executionId)) return;
      // The model step can compact evidence after the schema was built.
      if (source.ledger.current() !== source.head || covered().has(executionId)) return;
      return candidates.get(executionId);
    },
  });
}

/** Expand the model shorthand before ordinary invocation validation and authorization. */
export function expandWorkerControlRepair(
  record: Record<string, unknown>,
  context: DecisionValidationContext,
  offer: WorkerControlRepair | undefined,
  issues: WorkerDecisionValidationIssue[],
): Record<string, unknown> | undefined {
  const pending = context.pendingCapabilitySelection;
  const reject = (code: string, path: string, message: string) => {
    issues.push(createWorkerDecisionIssue(code, path, message));
    return undefined;
  };
  const canRepairSelection = context.decisionPhase === "capability_execution" &&
    context.allowedActions.includes("invoke_capability") && pending && offer &&
    offer.capabilityId === pending.capabilityId;
  if (!canRepairSelection) {
    return reject("worker_repair_unavailable", "decision.action", "Choose an action from this step's output contract.");
  }
  validateExactWorkerDecisionKeys(record, ["action", "executionId", "changes"], issues);
  if (issues.length) return;
  const { executionId } = record;
  const original = typeof executionId === "string" ? offer.resolve(executionId) : undefined;
  if (typeof executionId !== "string" || !original) {
    return reject("worker_repair_source_unavailable", "decision.executionId",
      "Use a listed failure with its full action still visible, or choose another action from the contract.");
  }
  const changes = readWorkerDecisionRecord(record.changes);
  if (!changes) return reject("worker_repair_changes_invalid", "decision.changes", "Supply an object of changed fields.");
  const capability = context.availableCapabilities.find(item => item.capabilityId === pending.capabilityId);
  const fixed = new Set(capability?.selectionControlIds);
  const entries = Object.entries(changes);
  const changesOnlyRemainingFields = capability && entries.every(([key]) =>
    !fixed.has(key) && Object.hasOwn(capability.controls.properties, key) &&
    (!capability.repairControlIds || capability.repairControlIds.includes(key)));
  if (!changesOnlyRemainingFields) {
    return reject("worker_repair_field_invalid", "decision.changes", "Use only the fields listed in the changes schema. Other inputs are reused automatically.");
  }
  const updates = Object.fromEntries(entries.filter(([, value]) => value !== null));
  const controls = { ...original, ...updates };
  if (isDeepStrictEqual(controls, original)) {
    const withdrawn = offer.recordUnchanged?.(executionId, changes);
    const fields = Object.keys(changes).filter(id => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(id)).slice(0, 4);
    const detail = fields.length ? " (" + fields.join(", ") + ")" : "";
    const alternative = offer.direct
      ? "Choose continue for a fresh operation or blocked if you cannot proceed."
      : "Supply the full corrected operation or return_failure if you cannot proceed.";
    const hint = withdrawn
      ? "You kept the same inputs" + detail + " twice. Repair is closed for this execution."
      : "Your correction kept the original inputs" + detail + ". Change a listed value to fix the failure.";
    return reject("worker_repair_unchanged", offer.direct ? "decision.selection.changes" : "decision.changes",
      hint + " " + alternative);
  }
  return { action: "invoke_capability", controls };
}

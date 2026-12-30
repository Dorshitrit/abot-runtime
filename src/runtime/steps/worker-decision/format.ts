import { canBatchDelegatedOperation } from "../../capabilities/core-tool-contracts.js";
import { executionOperationObjectiveSchema } from "../operation-objective.js";
import { hasValidWorkerObjective, workerObjectiveField } from "./selection-objective.js";
import { collectDecisionMaxLengthConstraints, projectStrictControlsSchema } from "../../model/decision-schema.js";
import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { createStructuredDecisionEnvelopeSchema } from "../../model/structured-decision-envelope.js";
import { isRoleCapabilityId } from "../../orchestration/role-calls/index.js";
import {
  WORKER_CAPABILITY_AUTHORING_OBJECTIVE_MAX_LENGTH,
  WORKER_CAPABILITY_COUNT_MAX,
  canOfferWorkerCapabilityBatchSelection,
  normalizeWorkerCapabilityControlsSchema,
  partitionWorkerCapabilityControlsSchema,
  validateWorkerCapabilitySelectionControls,
  type WorkerCapabilityControlsPartition,
  type WorkerCapabilityControlsSchema,
  type WorkerCapabilityDescriptor,
} from "../../orchestration/worker-capabilities/index.js";
import {
  WORKER_CAPABILITY_INTENT_MAX_LENGTH,
  type WorkerDecisionPhase,
  type WorkerOperationSelection,
} from "./contracts.js";

type WorkerDecisionFormatCapability = Readonly<{
  capabilityId: string;
  controls: WorkerCapabilityControlsSchema;
  controlsPartition: WorkerCapabilityControlsPartition;
  objectiveField: ReturnType<typeof workerObjectiveField>;
}>;

type WorkerCapabilitySelectionSchemaGroup = Readonly<{
  capabilities: readonly WorkerDecisionFormatCapability[];
  partition: WorkerCapabilityControlsPartition;
  objectiveField: ReturnType<typeof workerObjectiveField>;
}>;

const WORKER_CAPABILITY_CLIENT_INTENT_DESCRIPTION =
  "User-facing progress only. Omit execution details.";
const WORKER_CAPABILITY_AUTHORING_OBJECTIVE_DESCRIPTION =
  "Complete bounded content-authoring assignment for this payload. It cannot change the selected capability, controls, target, or authority.";

export function createWorkerDecisionFormat(
  options: Readonly<{
    capabilities?: readonly WorkerCapabilityDescriptor[];
    maxBatchCapabilityExecutions?: number;
    allowSingleCapabilityInvocation?: boolean;
    controlRepair?: Pick<import("./control-repair.js").WorkerControlRepair, "capabilityId" | "executionIds">;
    allowReturnResult?: boolean;
    pendingCapabilitySelection?: WorkerOperationSelection;
    pendingCapabilityBatchSelection?: readonly WorkerOperationSelection[];
  }> = {},
): ModelGatewayJsonSchemaFormat {
  if (
    options.capabilities !== undefined &&
    !Array.isArray(options.capabilities)
  ) {
    throw new Error("worker_capabilities_invalid");
  }
  const suppliedCapabilities = options.capabilities ?? [];
  const maxBatchCapabilityExecutions =
    options.maxBatchCapabilityExecutions ?? 0;
  const allowSingleCapabilityInvocation =
    options.allowSingleCapabilityInvocation !== false;
  const allowReturnResult = options.allowReturnResult !== false;
  const uniqueCapabilityIds = new Set(
    suppliedCapabilities.map((capability) => capability?.capabilityId),
  );
  if (
    suppliedCapabilities.length > WORKER_CAPABILITY_COUNT_MAX ||
    uniqueCapabilityIds.size !== suppliedCapabilities.length ||
    !Number.isInteger(maxBatchCapabilityExecutions) ||
    maxBatchCapabilityExecutions < 0
  ) {
    throw new Error("worker_capabilities_invalid");
  }
  const capabilities = Object.freeze(
    suppliedCapabilities.map((capability) => {
      if (
        typeof capability !== "object" ||
        capability === null ||
        !isRoleCapabilityId(capability.capabilityId) ||
        (capability.effect !== undefined && capability.effect !== "observation" &&
          capability.effect !== "mutation" &&
          capability.effect !== "mixed") ||
        (capability.requiresPayloadAuthoringObjective !== undefined &&
          capability.requiresPayloadAuthoringObjective !== true)
      ) {
        throw new Error("worker_capabilities_invalid");
      }
      const controls = normalizeWorkerCapabilityControlsSchema(
        capability.controls,
      );
      if (!controls.ok) {
        throw new Error("worker_capabilities_invalid");
      }
      const controlsPartition = partitionWorkerCapabilityControlsSchema(
        controls.value,
        capability.selectionControlIds,
        capability.repairControlIds,
      );
      if (!controlsPartition.ok) {
        throw new Error("worker_capabilities_invalid");
      }
      return Object.freeze({
        capabilityId: capability.capabilityId,
        controls: controls.value,
        controlsPartition: controlsPartition.value,
        objectiveField: workerObjectiveField(controlsPartition.value, capability.requiresPayloadAuthoringObjective),
      });
    }),
  );
  const batchCapabilities = capabilities.filter(canBatchDelegatedOperation);
  const pendingCapabilitySelection = options.pendingCapabilitySelection;
  const pendingCapabilityBatchSelection =
    options.pendingCapabilityBatchSelection;
  if (pendingCapabilitySelection && pendingCapabilityBatchSelection) {
    throw new Error("worker_pending_capability_selection_ambiguous");
  }
  if (
    pendingCapabilitySelection &&
    (!validPendingSelection(pendingCapabilitySelection, capabilities) ||
      pendingCapabilitySelection.intent.trim().length === 0 ||
      pendingCapabilitySelection.intent.length >
        WORKER_CAPABILITY_INTENT_MAX_LENGTH)
  ) {
    throw new Error("worker_pending_capability_selection_invalid");
  }
  if (
    pendingCapabilityBatchSelection &&
    (!Array.isArray(pendingCapabilityBatchSelection) ||
      pendingCapabilityBatchSelection.length < 2 ||
      pendingCapabilityBatchSelection.length > maxBatchCapabilityExecutions ||
      pendingCapabilityBatchSelection.some(
        (pending) =>
          !validPendingSelection(pending, batchCapabilities) ||
          pending.intent.trim().length === 0 ||
          pending.intent.length > WORKER_CAPABILITY_INTENT_MAX_LENGTH,
      ))
  ) {
    throw new Error("worker_pending_capability_batch_selection_invalid");
  }
  const decisionPhase: WorkerDecisionPhase =
    pendingCapabilitySelection || pendingCapabilityBatchSelection
      ? "capability_execution"
      : "capability_selection";
  const pendingSingleCapability = pendingCapabilitySelection
    ? capabilities.find(
        ({ capabilityId }) =>
          capabilityId === pendingCapabilitySelection.capabilityId,
      )!
    : undefined;
  const batchEnabled =
    pendingCapabilityBatchSelection !== undefined ||
    (decisionPhase === "capability_selection" &&
      maxBatchCapabilityExecutions >= 2 &&
      canOfferWorkerCapabilityBatchSelection(batchCapabilities));
  const selectionGroups = groupCapabilitiesBySelectionSchema(capabilities);
  const batchGroups = batchCapabilities.length === capabilities.length
    ? selectionGroups
    : groupCapabilitiesBySelectionSchema(batchCapabilities);
  const singleCapabilityVariants = !allowSingleCapabilityInvocation
    ? []
    : decisionPhase === "capability_selection"
      ? selectionGroups.map((group) =>
          exactObject({
            action: literal("invoke_capability"),
            ...selectionProperties(group),
          }),
        )
      : pendingSingleCapability
        ? [
            exactObject({
              action: literal("invoke_capability"),
              controls: projectStrictControlsSchema(
                pendingSingleCapability.controlsPartition.remainingSchema,
              ),
            }),
          ]
        : [];
  const pendingBatchCapabilities = pendingCapabilityBatchSelection?.map(
    ({ capabilityId }) =>
      capabilities.find(
        (capability) => capability.capabilityId === capabilityId,
      )!,
  );
  const batchInvocationsSchema = pendingCapabilityBatchSelection
    ? exactObject(
        Object.fromEntries(
          pendingBatchCapabilities!.map((capability, index) => [
            workerCapabilityBatchExecutionSlotId(index),
            {
              ...exactObject({
                controls: projectStrictControlsSchema(
                  capability.controlsPartition.remainingSchema,
                ),
              }),
              description: `Pending invocation ${index + 1} is frozen to capabilityId ${JSON.stringify(capability.capabilityId)} and any supplied selectionControls. Return only the remaining controls for this capability.`,
            },
          ]),
        ),
      )
    : {
        type: "array",
        minItems: 2,
        maxItems: maxBatchCapabilityExecutions,
        items: projectCapabilitySelectionItemSchema(batchGroups),
      };
  const returnResultVariants = allowReturnResult
    ? [
        exactObject({
          action: literal("return_result"),
        }),
      ]
    : [];
  const repairIds = options.controlRepair?.executionIds;
  const repairCapability = capabilities.find(item => item.capabilityId === options.controlRepair?.capabilityId);
  const repairVariants = allowSingleCapabilityInvocation && repairCapability && repairIds?.length
    ? [exactObject({
        action: literal("repair_capability"),
        executionId: enumeration(repairIds),
        changes: projectRepairChanges(repairCapability.controlsPartition),
      })]
    : [];
  const variants = [
    ...returnResultVariants,
    ...repairVariants,
    exactObject({
      action: literal("return_failure"),
      reason: { type: "string", minLength: 1 },
    }),
    ...singleCapabilityVariants,
    ...(batchEnabled
      ? [
          exactObject({
            action: literal("invoke_capabilities"),
            invocations: batchInvocationsSchema,
          }),
        ]
      : []),
  ];
  const schema = createStructuredDecisionEnvelopeSchema(variants);
  return {
    type: "json_schema",
    name: "worker_decision",
    strict: true,
    postValidatedSchemaConstraints: collectDecisionMaxLengthConstraints(schema),
    schema,
  };
}

/** The full input schema still applies to fresh calls and to the assembled execution. */
function projectRepairChanges({ remainingSchema, repairControlIds }: WorkerCapabilityControlsPartition) {
  const properties = remainingSchema.properties;
  return projectStrictControlsSchema({
    type: "object",
    additionalProperties: false,
    properties: repairControlIds
      ? Object.fromEntries(repairControlIds.map(id => [id, properties[id]!]))
      : properties,
    // Reusing the sole editable field would leave the failed invocation unchanged.
    required: repairControlIds?.length === 1 ? repairControlIds : [],
  });
}

export function workerCapabilityBatchExecutionSlotId(index: number): string {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("worker_capability_batch_execution_slot_invalid");
  }
  return `invocation_${index + 1}`;
}

function validPendingSelection(
  pending: WorkerOperationSelection,
  capabilities: readonly WorkerDecisionFormatCapability[],
): boolean {
  const capability = capabilities.find(
    ({ capabilityId }) => capabilityId === pending.capabilityId,
  );
  if (!capability) return false;
  const expectsSelectionControls =
    capability.controlsPartition.selectionControlIds.length > 0;
  if (
    Object.hasOwn(pending, "selectionControls") !== expectsSelectionControls ||
    !hasValidWorkerObjective(pending, capability.objectiveField)
  ) {
    return false;
  }
  return validateWorkerCapabilitySelectionControls(
    capability.controlsPartition,
    pending.selectionControls ?? {},
  ).ok;
}

function groupCapabilitiesBySelectionSchema(
  capabilities: readonly WorkerDecisionFormatCapability[],
): readonly WorkerCapabilitySelectionSchemaGroup[] {
  const groups = new Map<
    string,
    {
      capabilities: WorkerDecisionFormatCapability[];
      partition: WorkerCapabilityControlsPartition;
      objectiveField: ReturnType<typeof workerObjectiveField>;
    }
  >();
  for (const capability of capabilities) {
    const signature = JSON.stringify({
      selectionSchema: capability.controlsPartition.selectionSchema,
      objectiveField: capability.objectiveField,
    });
    const group = groups.get(signature) ?? {
      capabilities: [],
      partition: capability.controlsPartition,
      objectiveField: capability.objectiveField,
    };
    group.capabilities.push(capability);
    groups.set(signature, group);
  }
  return Object.freeze(
    [...groups.values()].map((group) =>
      Object.freeze({
        capabilities: Object.freeze([...group.capabilities]),
        partition: group.partition,
        objectiveField: group.objectiveField,
      }),
    ),
  );
}

function projectCapabilitySelectionItemSchema(
  groups: readonly WorkerCapabilitySelectionSchemaGroup[],
): Record<string, unknown> {
  const variants = groups.map(group => exactObject(selectionProperties(group)));
  return variants.length === 1 ? variants[0]! : { anyOf: variants };
}

function selectionProperties(group: WorkerCapabilitySelectionSchemaGroup) {
  return {
    capabilityId: enumeration(group.capabilities.map(({ capabilityId }) => capabilityId)),
    intent: capabilityIntentSelectionSchema(),
    ...(group.objectiveField === "authoringObjective"
      ? { authoringObjective: capabilityAuthoringObjectiveSelectionSchema() }
      : group.objectiveField === "operationObjective"
        ? { operationObjective: executionOperationObjectiveSchema() }
        : {}),
    ...(group.partition.selectionControlIds.length > 0
      ? { selectionControls: projectStrictControlsSchema(group.partition.selectionSchema) }
      : {}),
  };
}

function capabilityIntentSelectionSchema(): Record<string, unknown> {
  return {
    ...boundedText(WORKER_CAPABILITY_INTENT_MAX_LENGTH),
    description: WORKER_CAPABILITY_CLIENT_INTENT_DESCRIPTION,
  };
}

function capabilityAuthoringObjectiveSelectionSchema(): Record<
  string,
  unknown
> {
  return {
    ...boundedText(WORKER_CAPABILITY_AUTHORING_OBJECTIVE_MAX_LENGTH),
    description: WORKER_CAPABILITY_AUTHORING_OBJECTIVE_DESCRIPTION,
  };
}

function exactObject(
  properties: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function literal(value: string): Record<string, unknown> {
  return enumeration([value]);
}

function enumeration(values: readonly string[]): Record<string, unknown> {
  return { type: "string", enum: [...values] };
}

function boundedText(maxLength: number): Record<string, unknown> {
  return {
    type: "string",
    minLength: 1,
    maxLength,
  };
}

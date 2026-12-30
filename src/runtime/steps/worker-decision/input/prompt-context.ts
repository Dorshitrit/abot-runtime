import {
  projectUnsharedSuperDependencyResults,
  projectUnsharedWorkerObjective,
  parseSharedWorkerAssignment,
} from "../../../context/super-dependency-observations.js";
import { resolveConfiguredStepInstructionMetadata } from "../../../config/runner/step-instructions.js";
import {
  assessRequestMessagesBudget,
  projectRequestContext,
} from "../../../context/request-context.js";
import { buildSessionArtifactPathsMessage } from "../../../context/session-artifact-paths.js";
import { withoutWorkerAttachmentReferences } from "../../../context/chat-attachment-reference.js";
import { resolveModelContextBudget } from "../../../model/model-context-budget.js";
import { hasSuperContextContract } from "../../../context/super-context-policy.js";
import {
  partitionWorkerCapabilityControlsSchema,
  type WorkerCapabilityDescriptor,
} from "../../../orchestration/worker-capabilities/index.js";
import { projectCapabilityControlsInputReference } from "./controls-input-reference.js";
import { projectSuperWorkerControlsOutputContract } from "./controls-output-contract.js";
import {
  buildWorkerCapabilityExecutionInstructions,
  buildWorkerDecisionInstructions,
} from "../prompt.js";
import { WORKER_SESSION_ARTIFACT_PATH_PROJECTION_MAX } from "../runtime-path-refinement.js";
import { buildWorkerEvidenceAssessmentMessage } from "../evidence-assessment.js";
import {
  buildWorkerEvidenceCapabilitySelectionInstructions,
  hasFailedWorkerExecution,
  WORKER_ACCEPTED_EVIDENCE_INSTRUCTION,
  WORKER_FAILURE_CONTROLS,
} from "../evidence-stage-instructions.js";
import { projectWorkerCapabilityExecutionGuidance } from "./execution-guidance.js";
import type {
  PreparedWorkerDecisionSession,
  PreparedWorkerPromptContext,
  PreparedWorkerReferenceContext,
  ProjectedWorkerDecisionContext,
  WorkerPendingCapabilitySelection,
} from "./types.js";

export function prepareWorkerPromptContext(
  session: PreparedWorkerDecisionSession,
  references: PreparedWorkerReferenceContext,
): PreparedWorkerPromptContext {
  const { request, options, capabilitySelection } = session;
  const { dependencyResults, operationSupervision, resume } =
    session.canonicalState;
  const {
    selectedCapabilityExecution,
    selectedCapabilityBatchExecution,
    executionPending: capabilityExecutionPending,
  } = capabilitySelection;
  const {
    capabilitiesAvailable,
    capabilitySelectionRejection,
    capabilityCatalogProjection,
  } = session.contract;
  const { requestToolResultsMessage } = references;
  const controlsOutputContract = projectSuperWorkerControlsOutputContract(session);
  const budget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: session.diagnostic.modelStep,
    ...(request.modelPreference
      ? { modelPreference: request.modelPreference }
      : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
  const baseInstructions = capabilityExecutionPending
    ? buildWorkerCapabilityExecutionInstructions({
        selectedCapabilityBatchExecution:
          selectedCapabilityBatchExecution !== undefined,
        hasDependencyResults: dependencyResults.length > 0,
        hasRequestToolResults: requestToolResultsMessage !== undefined,
        controlsOutputContractAvailable: controlsOutputContract !== undefined,
        repairAvailable: session.contract.controlRepair !== undefined,
      })
    : options.evidenceAssessment
      ? buildWorkerEvidenceCapabilitySelectionInstructions(capabilitySelectionRejection !== undefined)
      : buildWorkerDecisionInstructions({
        capabilitiesAvailable,
        hasCapabilityResult: resume !== undefined,
        hasDependencyResults: dependencyResults.length > 0,
        hasRequestToolResults: options.requestToolResults.results.length > 0,
        hasOperationSupervision: operationSupervision !== undefined,
        hasCapabilitySelectionRejection:
          capabilitySelectionRejection !== undefined,
        capabilityCatalogProjection,
      });
  const builtInInstructions = [
    baseInstructions,
    ...(capabilityExecutionPending && hasFailedWorkerExecution(options)
      ? [WORKER_FAILURE_CONTROLS]
      : []),
    ...(controlsOutputContract ? [controlsOutputContract] : []),
    ...(capabilityExecutionPending && options.evidenceAssessment
      ? [WORKER_ACCEPTED_EVIDENCE_INSTRUCTION]
      : []),
    ...(capabilityExecutionPending
      ? projectWorkerCapabilityExecutionGuidance({
          selectedCapabilityExecution,
          selectedCapabilityBatchExecution,
        })
      : []),
  ].join("\n\n");
  const configuredInstructionMetadata =
    resolveConfiguredStepInstructionMetadata({
      runnerConfig: request.runnerConfig,
      modelStep: session.diagnostic.modelStep,
    });
  const prompt = buildWorkerAssignmentPrompt(session);

  return Object.freeze({
    budget,
    baseInstructions,
    instructions: builtInInstructions,
    configuredInstructionMetadata,
    prompt,
  });
}

export function projectWorkerDecisionContext(
  session: PreparedWorkerDecisionSession,
  references: PreparedWorkerReferenceContext,
  promptContext: PreparedWorkerPromptContext,
): ProjectedWorkerDecisionContext {
  const {
    request,
    options,
    diagnostic,
    eligibleSessionArtifactPaths,
    sessionArtifactPathAvailableCount,
  } = session;
  const { capabilities, executionPending: capabilityExecutionPending } =
    session.capabilitySelection;
  const { format } = session.contract;
  const {
    baseReferenceMessages,
    continuationMessages,
  } = references;
  const { budget, instructions, prompt } = promptContext;
  const authority =
    session.canonicalState.canonicalSource?.head.policy.authority;
  const usesSharedEvidenceContext =
    authority !== undefined &&
    hasSuperContextContract(authority, "delegated.worker");
  const sessionArtifactPathProjection = options.evidenceAssessment
    ? undefined
    : buildSessionArtifactPathsMessage({
        targets: eligibleSessionArtifactPaths,
        availableTargetCount: sessionArtifactPathAvailableCount,
        applicable: usesSharedEvidenceContext
          ? capabilities.some(
              (capability) =>
                (capability.runtimePathControlIds?.length ?? 0) > 0,
            )
          : phaseAuthorsRuntimePathControl(
              capabilities,
              capabilityExecutionPending,
            ),
        maxTargets: WORKER_SESSION_ARTIFACT_PATH_PROJECTION_MAX,
        fits: (message) =>
          assessRequestMessagesBudget({
            messages: [
              { role: "system", content: instructions },
              message,
              ...baseReferenceMessages,
              { role: "user", content: prompt },
              ...continuationMessages,
            ],
            format,
            budget,
          }).fits,
      });
  // Keep the original catalog for reselection. Controls already describe each selected operation.
  const sharedMessages = options.evidenceAssessment?.contextMessages;
  const referencesForPhase = usesSharedEvidenceContext && capabilityExecutionPending && sharedMessages
    ? withoutWorkerAttachmentReferences(sharedMessages).map(message => {
        if (message.role !== "user") return message;
        const assignment = parseSharedWorkerAssignment(message.content, session.callIdentity);
        if (!assignment) return message;
        const { availableCapabilities: _flat, availableCapabilityCatalog: _grouped, ...shared } = assignment;
        return Object.freeze({ ...message, content: JSON.stringify(shared) });
      })
    : sharedMessages;
  const referenceMessages = Object.freeze([
    ...(sessionArtifactPathProjection
      ? [sessionArtifactPathProjection.message]
      : []),
    ...(options.evidenceAssessment && referencesForPhase
      ? [
          ...referencesForPhase,
          buildWorkerEvidenceAssessmentMessage(options.evidenceAssessment),
        ]
      : baseReferenceMessages),
  ]);
  // Reuse original message objects so evidence provenance survives every phase.
  const sharedPrompt = capabilityExecutionPending
    ? buildWorkerAssignmentPrompt(session, "evidence_context")
    : prompt;
  const sharedContextMessages =
    sharedMessages ??
    Object.freeze([
      ...referenceMessages,
      Object.freeze({ role: "user" as const, content: sharedPrompt }),
      ...continuationMessages,
    ].map((message) => Object.freeze(message)));
  const context = projectRequestContext({
    instructions,
    format,
    historyMessages: [],
    prompt,
    referenceMessages,
    ...(!options.evidenceAssessment && continuationMessages.length > 0
      ? { continuationMessages }
      : {}),
    budget,
    diagnostic,
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
    deferCompactionFailure: true,
  });

  return Object.freeze({
    sessionArtifactPathProjection,
    referenceMessages,
    sharedContextMessages,
    context,
  });
}

export function buildWorkerAssignmentPrompt(
  session: PreparedWorkerDecisionSession,
  purpose: "current_model_call" | "evidence_context" = "current_model_call",
): string {
  const { callIdentity, objective, options } = session;
  const includeControlsReference = canProjectSuperControlsReference(session, purpose);
  const { dependencyResults, operationSupervision } = session.canonicalState;
  const {
    capabilities,
    pendingCapabilitySelection,
    pendingCapabilityBatchSelection,
    executionPending: capabilityExecutionPending,
  } = session.capabilitySelection;
  const {
    availableCapabilityAffordances,
    capabilitiesAvailable,
    capabilityPromptPayload,
    capabilitySelectionRejection,
  } = session.contract;
  if (options.evidenceAssessment && !capabilityExecutionPending) {
    return JSON.stringify({
      kind: "runtime_worker_capability_selection",
      callId: callIdentity.callId,
      ...(capabilitySelectionRejection ? { capabilitySelectionRejection } : {}),
    });
  }
  const projectedDependencies = options.evidenceAssessment && capabilityExecutionPending
    ? projectUnsharedSuperDependencyResults(
        dependencyResults, options.evidenceAssessment.contextMessages,
        session.canonicalState.canonicalSource?.head.policy.authority,
        callIdentity,
      )
    : dependencyResults;
  const identity = {
    callId: callIdentity.callId,
    parentCallId: callIdentity.parentCallId,
    depth: callIdentity.depth,
    invocationAttempt: callIdentity.invocationAttempt,
    objective: projectUnsharedWorkerObjective(objective, callIdentity, options.evidenceAssessment?.contextMessages),
    ...(options.call.workingDirectory !== undefined
      ? { workingDirectory: options.call.workingDirectory }
      : {}),
    ...(projectedDependencies.length > 0 ? { dependencyResults: projectedDependencies } : {}),
    ...(operationSupervision ? { operationSupervision } : {}),
  };

  if (capabilityExecutionPending) {
    return JSON.stringify({
      kind: "runtime_worker_capability_execution_assignment",
      ...identity,
      selectedCapabilityAffordances: availableCapabilityAffordances,
      ...(pendingCapabilitySelection
        ? {
            pendingCapabilitySelection:
              projectPendingCapabilityExecutionAssignment(
                pendingCapabilitySelection,
                capabilities,
                includeControlsReference,
                { repairAvailable: session.contract.controlRepair !== undefined },
              ),
          }
        : {}),
      ...(pendingCapabilityBatchSelection
        ? {
            pendingCapabilityBatchSelection:
              pendingCapabilityBatchSelection.map(
                (pending, index) => projectPendingCapabilityExecutionAssignment(
                  pending, capabilities, includeControlsReference,
                  { slot: `invocation_${index + 1}` },
                ),
              ),
          }
        : {}),
    });
  }

  return JSON.stringify({
    kind: "runtime_worker_assignment",
    ...identity,
    capabilitiesAvailable,
    ...(capabilitiesAvailable ? capabilityPromptPayload : {}),
    ...(capabilitySelectionRejection ? { capabilitySelectionRejection } : {}),
    availableChildRoleIds: [],
  });
}

function projectPendingCapabilityExecutionAssignment(
  pending: WorkerPendingCapabilitySelection,
  capabilities: readonly WorkerCapabilityDescriptor[],
  includeControlsReference: boolean,
  { slot, repairAvailable }: { slot?: string; repairAvailable?: boolean },
) {
  const assignment = {
    capabilityId: pending.capabilityId,
    ...(pending.operationObjective ? { operationObjective: pending.operationObjective } : {}),
    ...(pending.authoringObjective
      ? { authoringObjective: pending.authoringObjective }
      : {}),
    ...(pending.selectionControls
      ? { selectionControls: pending.selectionControls }
      : {}),
  };
  if (!includeControlsReference) return Object.freeze(assignment);
  const descriptor = capabilities.find(
    ({ capabilityId }) => capabilityId === pending.capabilityId,
  );
  if (!descriptor) throw new Error("worker_controls_reference_capability_missing");
  const partition = partitionWorkerCapabilityControlsSchema(
    descriptor.controls, descriptor.selectionControlIds,
  );
  if (!partition.ok) throw new Error("worker_controls_reference_partition_invalid");
  return Object.freeze({
    ...assignment,
    ...(slot ? { slot } : {}),
    ...projectCapabilityControlsInputReference(
      partition.value.remainingSchema, descriptor.controlDocumentation, repairAvailable,
    ),
  });
}

function canProjectSuperControlsReference(
  session: PreparedWorkerDecisionSession,
  purpose: "current_model_call" | "evidence_context",
): boolean {
  if (purpose !== "current_model_call") return false;
  const authority = session.canonicalState.canonicalSource?.head.policy.authority;
  if (!authority) return false;
  return hasSuperContextContract(authority, "delegated.worker");
}

function phaseAuthorsRuntimePathControl(
  capabilities: readonly WorkerCapabilityDescriptor[],
  capabilityExecutionPending: boolean,
): boolean {
  return capabilities.some((capability) => {
    const selectionControlIds = new Set(capability.selectionControlIds ?? []);
    return (capability.runtimePathControlIds ?? []).some((controlId) =>
      capabilityExecutionPending
        ? !selectionControlIds.has(controlId)
        : selectionControlIds.has(controlId),
    );
  });
}

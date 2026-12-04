import type { SupervisorToolEvidence } from "./supervisor-tool-evidence.js";
import type { CheckpointContinuationProjector } from "./semantic-compaction/continuation-projection.js";
import { readInheritedCompactionCheckpoint } from "./model-step-compaction-inheritance.js";
import { createResultSourceOverrideMap } from "./model-step-compaction-projection.js";
import { resolveSuperDependencyObservationCompaction } from "./super-dependency-observation-compaction.js";
import { createVerifiedCompactionProjection } from "./verified-compaction-projection.js";
import { createCheckpointCapacityCheck, createCheckpointFloorProbe, createConsumerCheckpointBudgetMeasurement } from "./semantic-compaction/consumer-checkpoint-budget.js";
import { resolveModelStepCompactionGenerationSources } from "./model-step-recompaction-sources.js";
import { selectRetainedCompactionSourceRefs } from "./model-step-compaction-retained-sources.js";
import type { SemanticCompactionGenerationParams } from "./semantic-compaction/generation-contracts.js";
import { withModelAbortSignal } from "../model/scoped-model-abort.js";
import { readOperationSupervisionEvidenceBinding } from "./operation-supervision-evidence-binding.js";
import { projectOperationSupervisionEvidenceClosure } from "./operation-supervision-evidence-projection.js";
import { superWorkerCompactionFailureOwner } from "./super-worker-compaction-failure.js";
import {
  withSuperCompactionFailure,
  type SuperCompactionFailureOwner,
} from "./super-compaction-failure-owner.js";
import { resolveSuperWorkerCompactionProjection } from "./super-worker-compaction-projection.js";
import type { SuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";
import type { PlannerDependencySelection } from "./super-planner-dependency-binding.js";
import { CompactionSourceInvariantError } from "./compaction-source-invariant.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelStep } from "../../shared/model-steps.js";
import type {
  ModelStepContextCompactionController,
  ModelStepCompactionStage,
} from "../model/model-step-port.js";
import type { ModelStepCompactionStageOutcome } from "../model/context-compaction-contracts.js";
import {
  SEMANTIC_COMPACTION_CONTEXT_LANE,
  assertValidSemanticCompactionCheckpoint,
  createSemanticCompactionSha256Fingerprint,
  generateSemanticCompactionCandidateBatched,
  sameSemanticCompactionCheckpointBinding,
  type SemanticCompactionCheckpoint,
  type SemanticCompactionCheckpointBinding,
  type SemanticCompactionSource,
  type SemanticCompactionRequest,
} from "./semantic-compaction/index.js";

type ModelStepCompactionOptions = Readonly<{
  call: Readonly<{
    roleId: string;
    callId: string;
    objective: string | null;
    activationCount?: number;
  }>;
  sourceRevision: number;
  allowedConsumers: readonly ModelStep[];
  scopeId?: string;
  scopeSuffix?: string;
  resultSourceOverrides?: readonly SemanticCompactionSource[];
  inheritedCheckpoint?: SemanticCompactionCheckpoint;
  superWorkerCompaction?: SuperWorkerCompactionSidecar;
  superPlannerDependencies?: PlannerDependencySelection;
  supervisorToolEvidence?: SupervisorToolEvidence;
  requireSuperWorkerSources?: boolean;
  consumer?: ModelStep;
  superFailureOwner?: SuperCompactionFailureOwner;
  projectContinuation?: CheckpointContinuationProjector;
  supportsProjectionRepair?: true;
  nextStepReserveTokens?: number;
  hasVerifiedCompactedEvidence?(messages: readonly ChatMessage[]): boolean;
  /** Tool calls whose results the consumer has not read yet; older sources are compacted first. */
  retainedToolCallIds?: readonly string[];
  projectSourceInput?: SemanticCompactionGenerationParams["projectSourceInput"];
  projectForCompaction?: ModelStepContextCompactionController["projectForCompaction"];
  bindProviderCheckpoint?(message: ChatMessage, checkpoint: SemanticCompactionCheckpoint): void;
  projectFixedCheckpointEvidence?(messages: readonly ChatMessage[]): readonly ChatMessage[];
}>;

export function createModelStepCompactionController(
  request: SemanticCompactionRequest,
  options: ModelStepCompactionOptions,
  generateCandidate = generateSemanticCompactionCandidateBatched,
): ModelStepContextCompactionController {
  if (!options.call.objective) {
    throw new Error("context_compaction_active_objective_required");
  }
  const scopeId =
    options.scopeId ??
    [
      "role",
      options.call.roleId,
      options.call.callId,
      options.scopeSuffix ?? "continuation",
    ].join(":");
  const binding: SemanticCompactionCheckpointBinding = Object.freeze({
    requestId: request.requestId,
    currentRequestFingerprint: createSemanticCompactionSha256Fingerprint(
      request.prompt,
    ),
    roleId: options.call.roleId,
    callId: options.call.callId,
    objectiveFingerprint: createSemanticCompactionSha256Fingerprint(
      options.call.objective,
    ),
    contextLane: SEMANTIC_COMPACTION_CONTEXT_LANE,
    allowedConsumers: Object.freeze([...options.allowedConsumers]),
  });
  const store = request.contextCompactionStore;
  if (!store) {
    throw new Error("context_compaction_store_required");
  }
  const inherited = readInheritedCompactionCheckpoint({
    checkpoint: options.inheritedCheckpoint,
    store,
    binding,
    scopeId,
    sourceRevision: options.sourceRevision,
  });
  const verifiedProjection = createVerifiedCompactionProjection();
  let projectedCheckpoint: SemanticCompactionCheckpoint | undefined;
  const reconcileEvidence = (
    messages: readonly ChatMessage[],
    checkpoint?: SemanticCompactionCheckpoint,
  ) =>
    projectOperationSupervisionEvidenceClosure(
      messages,
      {
        requestId: request.requestId,
        call: options.call,
        sourceRevision: options.sourceRevision,
        consumer: options.consumer,
      },
      checkpoint ? { checkpoint, store } : undefined,
    );
  const sourceProjection = (messages: readonly ChatMessage[]) => {
    const sidecar = resolveSuperWorkerCompactionProjection(
      messages,
      {
        requestId: request.requestId,
        callId: options.call.callId,
        sourceRevision: options.sourceRevision,
      },
      options.superWorkerCompaction,
      options.requireSuperWorkerSources,
    );
    const failureOwner =
      superWorkerCompactionFailureOwner(
        sidecar,
        options.consumer,
        "model_context_projection",
        scopeId,
      ) ?? options.superFailureOwner;
    withSuperCompactionFailure(failureOwner, () => reconcileEvidence(messages));
    const projection: ReturnType<typeof resolveSuperDependencyObservationCompaction> =
      options.supervisorToolEvidence?.compaction ?? resolveSuperDependencyObservationCompaction(options.superPlannerDependencies ?? sidecar);
    return {
      sidecar,
      failureOwner,
      projection,
      overrides: createResultSourceOverrideMap(
        sidecar?.sources ?? options.resultSourceOverrides ?? [],
      ),
    };
  };

  const readPrevious = (
    messages: readonly ChatMessage[],
  ): SemanticCompactionCheckpoint | undefined => {
    const previous = store.get(scopeId);
    if (!previous) return undefined;
    assertValidSemanticCompactionCheckpoint(previous);
    if (
      (options.requireSuperWorkerSources ||
        options.superFailureOwner ||
        messages.some(readOperationSupervisionEvidenceBinding)) &&
      previous.sourceRevision > options.sourceRevision
    ) {
      throw new Error("context_compaction_checkpoint_revision_invalid");
    }
    if (!sameSemanticCompactionCheckpointBinding(previous, binding)) {
      throw new Error("context_compaction_checkpoint_not_applicable");
    }
    return previous;
  };

  const activeStage = Object.freeze<ModelStepCompactionStage>({
    compactionScope: "active_request",
    scopeId,
    ...(options.supportsProjectionRepair ? { supportsProjectionRepair: true } : {}),
    ...(options.nextStepReserveTokens !== undefined ? { nextStepReserveTokens: options.nextStepReserveTokens } : {}),
    async prepare(messages, context) {
      const {
        sidecar,
        failureOwner,
        overrides: resultSourceOverrides,
        projection,
      } = sourceProjection(messages);
      const previous = withSuperCompactionFailure(failureOwner, () =>
        readPrevious(messages),
      );
      const evidence = previous ?? inherited;
      const scanned = projection.scanCompactionSources(
        messages,
        scopeId,
        resultSourceOverrides,
        sidecar,
      );
      const covered = new Map(
        evidence?.sourceDigests.map((source) => [source.sourceRef, source]) ??
          [],
      );
      const uncovered = withSuperCompactionFailure(failureOwner, () =>
        scanned.filter(({ source }) => {
          const existing = covered.get(source.sourceRef);
          if (!existing) return true;
          if (existing.sourceFingerprint !== source.sourceFingerprint) {
            if (failureOwner) {
              throw new CompactionSourceInvariantError(
                "context_compaction_source_identity_conflict",
                source.sourceRef,
              );
            }
            throw new Error("context_compaction_source_identity_conflict");
          }
          return false;
        }),
      );
      const retainedSourceRefs = selectRetainedCompactionSourceRefs({
        messages, uncovered, context, retainedToolCallIds: options.retainedToolCallIds,
      });
      // With `mustBeAdmitted`, a projection that keeps retained sources is offered only when the
      // model boundary confirms it, first for the smallest possible checkpoint and then for the real one.
      const confirmsAdmission = async (projected: readonly ChatMessage[]) =>
        (await context?.canAdmitProjection?.(projected)) === true;
      const prepareCovering = async (
        newSources: readonly SemanticCompactionSource[],
        mustBeAdmitted: boolean,
      ): Promise<ModelStepCompactionStageOutcome | undefined> => {
        const generationSources = withSuperCompactionFailure(failureOwner, () =>
          resolveModelStepCompactionGenerationSources({
            store, previous, inherited, newSources,
            // A different consumer can exceed its cap even if every source is already covered.
            // Rebuild from the verified originals only on the final hard-budget path.
            recompactFromSources: context?.recompactFromSources ||
              (!mustBeAdmitted && !newSources.length && evidence && context?.assessConsumerInput ? true : undefined),
          }),
        );
        const hasCompactionSources = generationSources.sources.length > 0;
        if (!hasCompactionSources) {
          return Object.freeze({
            kind: "unavailable",
            reason: evidence ? "no_new_sources" : "no_eligible_sources",
          });
        }
        const projectCandidate = (candidate: SemanticCompactionCheckpoint, recordStandaloneCheckpoint?: (message: ChatMessage) => void) =>
          withSuperCompactionFailure(failureOwner, () =>
            reconcileEvidence(
              projection.projectCheckpointMessages(
                messages, scopeId, candidate, resultSourceOverrides,
                failureOwner !== undefined, undefined,
                { replacesScopeId: inherited?.scopeId, projectContinuation: options.projectContinuation,
                  recordStandaloneCheckpoint(message) {
                    recordStandaloneCheckpoint?.(message);
                    options.bindProviderCheckpoint?.(message, candidate);
                  },
                },
              ),
              candidate,
            ),
          );
        const canRetainProjection = context?.canRetainProjection;
        const floor = createCheckpointFloorProbe({
          binding, scopeId, sourceRevision: options.sourceRevision, ...generationSources,
        });
        if (mustBeAdmitted && !(await confirmsAdmission(projectCandidate(floor)))) return undefined;
        const assessConsumer = mustBeAdmitted ? undefined : context?.assessConsumerInput;
        const capacity = createCheckpointCapacityCheck(options.consumer, assessConsumer, projectCandidate);
        const scopedRequest = withModelAbortSignal(request, context?.abortSignal);
        const candidate = await generateCandidate({
          request: scopedRequest,
          scopeId,
          binding,
          sourceRevision: options.sourceRevision,
          preservationObjective: options.call.objective!,
          boundSteeringVersion: context?.boundSteeringVersion,
          projectionRepair: context?.projectionRepair,
          onProgress: context?.onProgress,
          consumer: options.consumer,
          measureCheckpointTarget: createConsumerCheckpointBudgetMeasurement(context?.measureCheckpointBudget, projectCandidate, options.projectFixedCheckpointEvidence),
          checkCheckpointCapacity: capacity?.check,
          ...(assessConsumer ? {
            assessCheckpointProjection: (checkpoint: SemanticCompactionCheckpoint) =>
              assessConsumer(projectCandidate(checkpoint), scopedRequest.abortSignal),
          } : {}),
          ...(options.projectSourceInput ? { projectSourceInput: options.projectSourceInput } : {}),
          ...generationSources,
          ...(canRetainProjection ? {
            canRetainCandidate: (candidate: SemanticCompactionCheckpoint) =>
              canRetainProjection(projectCandidate(candidate)),
          } : {}),
          ...(sidecar || failureOwner
            ? { registrationMode: "atomic" as const }
            : {}),
          ...(failureOwner ? { failureOwner } : {}),
        });
        const preparedMessages = projectCandidate(candidate);
        if (mustBeAdmitted && !(await confirmsAdmission(preparedMessages))) return undefined;
        return Object.freeze({
          kind: "prepared",
          preparation: Object.freeze({
            messages: preparedMessages,
            ...(capacity?.repaired ? { usedCapacityRepair: true as const } : {}),
            hasExhaustedCompactionSources:
              projection.scanCompactionSources(
                preparedMessages,
                scopeId,
                resultSourceOverrides,
                sidecar,
              ).length === 0,
            commit() {
              withSuperCompactionFailure(failureOwner, () =>
                store.commit(candidate),
              );
            },
            scopeId,
            sourceRevision: candidate.sourceRevision,
            coveredSourceCount: candidate.sourceDigests.length,
          }),
        });
      };
      const newSources = uncovered.map(({ source }) => source);
      const olderFirst = retainedSourceRefs.size > 0
        ? await prepareCovering(newSources.filter(({ sourceRef }) => !retainedSourceRefs.has(sourceRef)), true)
        : undefined;
      if (olderFirst?.kind === "prepared") return olderFirst;
      const everything = await prepareCovering(newSources, false);
      if (!everything) throw new Error("context_compaction_preparation_missing");
      return everything;
    },
  });

  return Object.freeze({
    ...(options.projectForCompaction ? { projectForCompaction: options.projectForCompaction } : {}),
    project(messages) {
      verifiedProjection.clear();
      const { failureOwner, overrides: resultSourceOverrides, projection } =
        sourceProjection(messages);
      const previous = withSuperCompactionFailure(failureOwner, () =>
        readPrevious(messages),
      );
      const evidence = previous ?? inherited;
      projectedCheckpoint = evidence;
      return withSuperCompactionFailure(failureOwner, () =>
        reconcileEvidence(
          evidence
            ? projection.projectCheckpointMessages(
                messages,
                scopeId,
                evidence,
                resultSourceOverrides,
                failureOwner !== undefined,
                verifiedProjection.record,
                {
                  includeContinuation: previous !== undefined,
                  recordStandaloneCheckpoint: message => options.bindProviderCheckpoint?.(message, evidence),
                  projectContinuation: options.projectContinuation,
                  replacesScopeId: inherited?.scopeId,
                },
              )
            : projection.projectUncompactedMessages?.(messages) ?? [...messages],
          evidence,
        ),
      );
    },
    hasExhaustedVerifiedCompactionSources(messages) {
      const ownProjection =
        projectedCheckpoint !== undefined &&
        store.get(projectedCheckpoint.scopeId) === projectedCheckpoint &&
        verifiedProjection.contains(messages);
      const hasVerifiedCompactedEvidence = ownProjection ||
        options.supervisorToolEvidence?.hasVerifiedCompactedEvidence(messages) ||
        options.hasVerifiedCompactedEvidence?.(messages);
      if (!hasVerifiedCompactedEvidence) return false;
      const { sidecar, overrides, projection } = sourceProjection(messages);
      return (
        projection.scanCompactionSources(messages, scopeId, overrides, sidecar).length === 0
      );
    },
    getStages() {
      return Object.freeze([activeStage]);
    },
  });
}

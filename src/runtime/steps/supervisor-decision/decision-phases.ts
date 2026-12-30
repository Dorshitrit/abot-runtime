import type { ChatMessage } from "../../../model-gateway/types.js";
import { optionalExpandedMemory } from "../../long-term-memory/projection.js";
import { invokeStructuredModelStep, StructuredModelInvalidOutputError, type StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import { reduceSupervisorDelegationBrief } from "./capability-brief.js";
import { withSuperFileWriteEvidence } from "../../context/super-file-write-evidence.js";
import type { ModelStepContextCompactionController, ModelStepOptionalContextProjection } from "../../model/model-step-port.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import type { RequestSteeringInbox } from "../../request/request-steering.js";
import type { SupervisorDecision, SupervisorDecisionOutcome, SupervisorDecisionDiagnosticContext, SupervisorRoutingDecision } from "./contracts.js";
import { traceSupervisorModelCompleted, traceSupervisorModelFailed, traceSupervisorModelStarted } from "./diagnostics.js";
import { buildSupervisorDecisionInput } from "./input.js";
import { parseSupervisorDecisionOutput } from "./parser.js";
import { withProcedureReminder } from "./procedure-recheck.js";
import { parseSupervisorDelegationOutput } from "./delegation-contract.js";
import { createSupervisorArtifactPathsOptionalProjection } from "./artifact-paths.js";
import type { MemoryCandidate } from "../../long-term-memory/contracts.js";
import { parseSupervisorMemoryRoutingOutput } from "./memory-fusion.js";
import { deferSupervisorMemoryRouting, SupervisorMemoryRoutingBudgetFallback, type SupervisorMemoryRouting } from "./memory-routing.js";
import { parseSupervisorResumeSkillRead, SupervisorResumeSkillRoutingBudgetFallback, type SupervisorResumeSkillRead, type SupervisorResumeSkillRouting } from "./resume-skill-routing.js";

type AcceptedSupervisorPhase<T> = Readonly<{
  decision: T; steeringVersion: number; memoryCandidates?: readonly MemoryCandidate[];
}>;

export function createDecisionOutcome(
  decision: SupervisorDecision,
  steeringVersion: number,
  memoryCandidates?: readonly MemoryCandidate[],
): SupervisorDecisionOutcome {
  return Object.freeze({ decision: Object.freeze(decision), steeringVersion,
    ...(decision.action === "respond" && memoryCandidates !== undefined ? { memoryCandidates } : {}),
  });
}

export async function runRoutingPhase(params: {
  request: RequestExecutionScope;
  initialMemoryMessage?: ChatMessage;
  requestSteering: RequestSteeringInbox;
  boundSteeringVersion?: number;
  recheck?: boolean;
  input: ReturnType<typeof buildSupervisorDecisionInput>;
  diagnostic: SupervisorDecisionDiagnosticContext;
  toolEvidenceInput: Parameters<typeof withSuperFileWriteEvidence>[2];
  contextCompaction: ModelStepContextCompactionController;
  resumeSkillRouting?: SupervisorResumeSkillRouting;
  memoryRouting?: SupervisorMemoryRouting & Readonly<{
    contextCompaction: ModelStepContextCompactionController;
  }>;
}): Promise<AcceptedSupervisorPhase<SupervisorRoutingDecision | SupervisorResumeSkillRead>> {
  const startedAt = Date.now();
  let hasParsedFusedOutput = false;
  traceSupervisorModelStarted({
    diagnostic: params.diagnostic,
    allowMemoryRecall: params.input.allowMemoryRecall,
    allowSkillAuthoring: params.input.allowSkillAuthoring,
    messageCount: params.input.context.messages.length,
    messageCharacterCount: params.input.context.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    ),
    includeAcknowledgement: params.input.includeAcknowledgement,
    includeTitle: params.input.includeTitle,
    allowedRoleIds: params.input.allowedRoleIds,
    remainingRoleCalls: params.input.remainingRoleCalls,
    availableWorkerCapabilityCatalog:
      params.input.availableWorkerCapabilityCatalog,
  });

  try {
    const parseRoutingOutput = params.input.delegationOnly
      ? parseSupervisorDelegationOutput
      : parseSupervisorDecisionOutput;
    // Only the selected routing controller receives optional paths, including after fusion fallback.
    const { contextCompaction, ...policy } = resolveSupervisorRoutingContextPolicy(params, () => hasParsedFusedOutput);
    const accepted = await invokeStructuredModelStep<AcceptedSupervisorPhase<SupervisorRoutingDecision | SupervisorResumeSkillRead>>({
      request: params.request,
      boundSteeringVersion: params.boundSteeringVersion,
      modelStep: params.input.modelStep,
      format: params.memoryRouting?.format ?? params.input.format,
      messages: withProcedureReminder(params.memoryRouting?.messages ?? params.input.context.messages, params.recheck),
      ...policy,
      ...(contextCompaction ? {
        contextCompaction: await withSuperFileWriteEvidence(contextCompaction, params.request, params.toolEvidenceInput),
      } : {}),
      timeoutReason: "supervisor_decision_timeout",
      invalidOutputReason: "invalid_supervisor_decision",
      parse: (text) => {
        if (params.memoryRouting || params.resumeSkillRouting) hasParsedFusedOutput = true;
        if (params.resumeSkillRouting) {
          const read = parseSupervisorResumeSkillRead(text, params.resumeSkillRouting.eligibleSkillIds);
          if (read) return captureAcceptedPhase(read, params.requestSteering);
        }
        const parseRouting = (routingText: string) => parseRoutingOutput(routingText, {
            includeAcknowledgement: params.input.includeAcknowledgement,
            includeTitle: params.input.includeTitle,
            includeResponseRecommendation:
              params.input.includeResponseRecommendation,
            allowMemoryRecall: params.input.allowMemoryRecall,
            allowSkillAuthoring: params.input.allowSkillAuthoring,
            allowedRoleIds: params.input.allowedRoleIds,
            remainingRoleCalls: params.input.remainingRoleCalls,
            availableWorkerCapabilityCatalog:
              params.input.availableWorkerCapabilityCatalog,
            diagnostic: params.diagnostic,
          });
        if (!params.memoryRouting) return captureAcceptedPhase(parseRouting(text), params.requestSteering);
        const parsed = parseSupervisorMemoryRoutingOutput(text, parseRouting, params.memoryRouting.context);
        if (!parsed.ok) return parsed;
        return { ok: true, decision: Object.freeze({
          ...parsed.decision, steeringVersion: params.requestSteering.snapshot().version,
        }) };
      },
    });
    traceSupervisorModelCompleted({
      diagnostic: params.diagnostic,
      decision: accepted.decision,
      durationMs: Date.now() - startedAt,
    });
    return accepted;
  } catch (error: unknown) {
    if (params.memoryRouting && error instanceof SupervisorMemoryRoutingBudgetFallback) {
      return runRoutingPhase({ ...params, memoryRouting: undefined });
    }
    tracePhaseFailure(params.diagnostic, startedAt, error);
    throw error;
  }
}

function resolveSupervisorRoutingContextPolicy(
  params: Pick<Parameters<typeof runRoutingPhase>[0], "request" | "input" | "memoryRouting" | "contextCompaction" | "resumeSkillRouting" | "initialMemoryMessage">,
  hasParsedFusedOutput: () => boolean,
): Readonly<{
  contextRetention?: "exact";
  optionalContextProjection?: ModelStepOptionalContextProjection;
  contextCompaction?: ModelStepContextCompactionController;
}> {
  // Defer memory first so a fitting Skill/routing decision stays combined.
  if (params.memoryRouting) return {
    contextCompaction: params.memoryRouting.contextCompaction,
    optionalContextProjection: (messages) => {
      // Preserve the repair loop; subsequent pressure uses canonical compaction.
      if (hasParsedFusedOutput()) return messages;
      return deferSupervisorMemoryRouting(params.request);
    },
  };
  if (params.resumeSkillRouting) return {
    contextCompaction: params.contextCompaction,
    optionalContextProjection: (messages) => {
      if (hasParsedFusedOutput()) return messages;
      throw new SupervisorResumeSkillRoutingBudgetFallback();
    },
  };
  if (!params.input.delegationOnly) return {
    contextCompaction: params.contextCompaction,
    optionalContextProjection: optionalExpandedMemory(params.initialMemoryMessage),
  };
  return {
    contextRetention: "exact",
    optionalContextProjection: optionalExpandedMemory(params.initialMemoryMessage, undefined, messages => {
      const projected = createSupervisorArtifactPathsOptionalProjection({
        projection: params.input.artifactPathsProjection,
      })?.(messages) ?? messages;
      return reduceSupervisorDelegationBrief(projected, params.input.minimumDelegationBrief);
    }),
  };
}

function captureAcceptedPhase<T>(
  parsed: StructuredModelParseResult<T>,
  requestSteering: RequestSteeringInbox,
): StructuredModelParseResult<AcceptedSupervisorPhase<T>> {
  if (!parsed.ok) {
    return parsed;
  }
  return Object.freeze({
    ok: true as const,
    decision: Object.freeze({
      decision: parsed.decision,
      steeringVersion: requestSteering.snapshot().version,
    }),
  });
}

function tracePhaseFailure(
  diagnostic: SupervisorDecisionDiagnosticContext,
  startedAt: number,
  error: unknown,
): void {
  traceSupervisorModelFailed({
    diagnostic,
    durationMs: Date.now() - startedAt,
    errorType: error instanceof Error && error.name ? error.name : typeof error,
    invalidStructuredOutput: error instanceof StructuredModelInvalidOutputError,
  });
}

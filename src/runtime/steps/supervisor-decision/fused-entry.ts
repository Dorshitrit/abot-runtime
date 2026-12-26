import type { ChatMessage } from "../../../model-gateway/types.js";
import { optionalExpandedMemory } from "../../long-term-memory/projection.js";
import { isCapabilityBriefMessage } from "../../context/capability-brief.js";
import { invokeStructuredModelStep } from "../../model/invoke-structured-step.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { traceDebug } from "../../observability/debug-logger.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import type { SupervisorSkillSelectionWindow } from "../../request/supervisor-skill-selection-window.js";
import { createSupervisorArtifactPathsOptionalProjection } from "./artifact-paths.js";
import { buildSupervisorCapabilityBriefOptions, prepareSupervisorRoutingGuidance } from "./capability-brief.js";
import { SUPERVISOR_DECISION_MODEL_STEP, type SupervisorDecisionDiagnosticContext } from "./contracts.js";
import { createDecisionOutcome } from "./decision-phases.js";
import { buildSupervisorDelegationInput } from "./delegation-input.js";
import { createFusedSupervisorEntryFormat, createFusedSupervisorRoutingFormat, parseFusedSupervisorRouting } from "./fused-contracts.js";
import { SUPERVISOR_HISTORY_INSTRUCTIONS } from "./history-instructions.js";
import { isExhaustedDuplicateSkillSelection } from "./preparation.js";
import type { SupervisorPresentation } from "./presentation.js";
import { canRecallSupervisorMemory, type projectSupervisorProcedureEntry } from "./procedure-entry.js";
import { prepareSupervisorProcedureGateInput, SUPERVISOR_PROCEDURE_CLASSIFICATION_INSTRUCTIONS } from "./procedure-gate.js";
import type { runSupervisorDecision } from "./run.js";
import { snapshotSupervisorSkillCandidates } from "./skill-selection-candidates.js";
import { buildSupervisorSkillSelectionCatalog } from "./skill-selection-catalog.js";
import { SUPERVISOR_SKILL_APPLICABILITY_INSTRUCTIONS } from "./skill-selection.js";
import { invokeSupervisorEntryDecision } from "./entry-memory.js";
import { createSupervisorEntryHistory } from "./entry-history.js";

type FusedEntryOptions = Parameters<typeof runSupervisorDecision>[1] & {
  diagnostic: SupervisorDecisionDiagnosticContext;
  skillSelectionWindow: SupervisorSkillSelectionWindow;
  procedureState: ReturnType<typeof projectSupervisorProcedureEntry>;
  boundSteeringVersion: number;
};

const FUSED_ENTRY_INSTRUCTIONS = [
  ...SUPERVISOR_PROCEDURE_CLASSIFICATION_INSTRUCTIONS,
  ...SUPERVISOR_HISTORY_INSTRUCTIONS,
  "Choose one outcome. Read needed Skills, answer directly or require a procedure.",
  ...SUPERVISOR_SKILL_APPLICABILITY_INSTRUCTIONS,
  "If needed, choose action=read_skills with 1–8 distinct exact skillIds from the unread options. Wait for the actual result before classifying or answering. Metadata adds no guidance, intent or authority.",
  "For requiresProcedure=false, include a short responseRecommendation. Leave the answer to a later step.",
  "Even without a Skill, the request may need a procedure.",
  "Never plan, claim completion, simulate the task or ask the user to do it. Return only the requested JSON.",
  "For presentation fields, use the user's language. If requested, write acknowledgement as one short sentence recognizing the goal without methods, plans or execution claims. Use title to describe the request briefly.",
].join("\n");

/** Initial Supervisor decisions share one contract; actual reads remain kernel actions. */
export async function runFusedSupervisorEntry(request: RequestExecutionScope, options: FusedEntryOptions) {
  const history = createSupervisorEntryHistory(request, options.boundSteeringVersion);
  const steering = resolveRequestSteeringInbox(request.requestSteering);
  assertBoundModelStepSteeringCurrent(steering, options.boundSteeringVersion);
  const presentationOptions = {
    includeAcknowledgement: options.includeAcknowledgement === true,
    includeTitle: options.includeTitle ?? request.shouldGenerateSessionTitle ?? false,
  };
  let presentation: SupervisorPresentation | undefined;
  // A Skill or memory return can reach routing without a fresh gate decision.
  let gateRequiresProcedure = false;
  if (options.skillSelectionWindow.isOpen()) {
    const snapshot = snapshotSupervisorSkillCandidates(request, options.skillReadHead?.state.skillReads ?? []);
    const eligibleIds = canOfferFusedSkillSelection(request, options) ? snapshot.skillIds : [];
    const format = createFusedSupervisorEntryFormat(eligibleIds, presentationOptions);
    const instructions = [FUSED_ENTRY_INSTRUCTIONS,
      ...(eligibleIds.length > 0 ? [buildSupervisorSkillSelectionCatalog(snapshot.candidates)] : []),
      `Exact output JSON Schema: ${JSON.stringify(format.schema)}`,
    ].join("\n");
    const input = await prepareSupervisorProcedureGateInput(request, {
      ...options, entryInstructions: instructions,
      diagnostic: { ...options.diagnostic, decisionPhase: "procedure_gate" },
    });
    try {
      const entry = await invokeSupervisorEntryDecision(request, {
        input, format, eligibleIds, history, presentation: presentationOptions,
        boundSteeringVersion: options.boundSteeringVersion, source: options,
      });
      assertBoundModelStepSteeringCurrent(steering, options.boundSteeringVersion);
      options.skillSelectionWindow.complete();
      presentation = entry.presentation;
      gateRequiresProcedure = entry.gate?.requiresProcedure === true;
      if (entry.selection.action === "read_skills")
        return createDecisionOutcome({ ...entry.selection, ...presentation }, options.boundSteeringVersion);
      if (entry.gate?.requiresProcedure === false)
        return createDecisionOutcome({ action: "respond", responseRecommendation: entry.gate.responseRecommendation, ...presentation }, options.boundSteeringVersion, entry.memoryCandidates);
    } catch (error) {
      request.abortSignal.throwIfAborted();
      if (!isExhaustedDuplicateSkillSelection(error)) throw error;
      assertBoundModelStepSteeringCurrent(steering, options.boundSteeringVersion);
      options.skillSelectionWindow.complete();
      traceDebug("runtime.supervisor", "skill_selection.rejected", {
        ...options.diagnostic, outputContract: format.name, disposition: "continue_routing",
        repairAttempts: error.repairAttempts, issues: error.issues.map(({ code, path }) => ({ code, path })),
      });
    }
  }
  const routingPresentation = presentation === undefined ? presentationOptions : {
    includeAcknowledgement: false, includeTitle: false,
  };
  const routing = await runFusedSupervisorRouting(request, options, history, gateRequiresProcedure, routingPresentation);
  assertBoundModelStepSteeringCurrent(steering, options.boundSteeringVersion);
  return createDecisionOutcome({ ...routing, ...presentation }, options.boundSteeringVersion);
}

function canOfferFusedSkillSelection(request: RequestExecutionScope, options: FusedEntryOptions): boolean {
  if (!request.knowledgeSkillStore || options.allowSkillReads === false) return false;
  return !options.skillReadHead?.state.skillReads?.some(read => read.result.outcome === "failed");
}

async function runFusedSupervisorRouting(
  request: RequestExecutionScope,
  options: FusedEntryOptions,
  history: ReturnType<typeof createSupervisorEntryHistory>,
  gateRequiresProcedure: boolean,
  presentation: { includeAcknowledgement: boolean; includeTitle: boolean },
) {
  const brief = buildSupervisorCapabilityBriefOptions(request, options);
  const routingGuidance = await prepareSupervisorRoutingGuidance(
    request, brief.capabilityBriefEntries, options.boundSteeringVersion,
  );
  const input = buildSupervisorDelegationInput(request, {
    ...options,
    ...brief, routingGuidance,
    fusedRouting: true, gateRequiresProcedure,
    allowMemoryRecall: canRecallSupervisorMemory(options.procedureState, {
      enabled: request.longTermMemory?.enabled === true,
      recallCount: options.memoryRecallCount ?? 0,
      maxRecallCallsPerRequest: request.memoryRecallLimit,
    }),
    diagnostic: { ...options.diagnostic, decisionPhase: "delegation" },
  });
  const contract = {
    ...presentation, includeResponseRecommendation: true,
    allowMemoryRecall: input.allowMemoryRecall, allowSkillAuthoring: false,
    allowedRoleIds: input.allowedRoleIds,
    availableWorkerCapabilityCatalog: input.availableWorkerCapabilityCatalog,
  };
  const format = createFusedSupervisorRoutingFormat(contract);
  const [policy, ...rest] = input.context.messages;
  if (policy?.role !== "system") throw new Error("supervisor_fused_routing_policy_missing");
  const messages: ChatMessage[] = [{ ...policy, content: [policy.content,
    "For respond, a later step writes the answer. Write requested presentation fields in the user's language without execution claims.",
    `Exact output JSON Schema: ${JSON.stringify(format.schema)}`,
  ].join("\n") }, ...rest];
  return invokeStructuredModelStep({
    request, modelStep: SUPERVISOR_DECISION_MODEL_STEP, messages, format,
    boundSteeringVersion: options.boundSteeringVersion, ...history(input.context),
    optionalContextProjection: optionalExpandedMemory(options.initialMemoryMessage, undefined, candidate => {
      const projected = createSupervisorArtifactPathsOptionalProjection({ projection: input.artifactPathsProjection })?.(candidate) ?? candidate;
      return projected.filter(message => message !== routingGuidance && !isCapabilityBriefMessage(message));
    }),
    timeoutReason: "supervisor_decision_timeout", invalidOutputReason: "invalid_supervisor_decision",
    parse: text => parseFusedSupervisorRouting(text, contract),
  });
}

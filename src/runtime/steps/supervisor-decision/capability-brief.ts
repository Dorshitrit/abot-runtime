import { projectSupervisorWorkerCapabilityBriefEntries } from "../../orchestration/worker-capabilities/supervisor-skill-authority.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import { isCapabilityBriefMessage } from "../../context/capability-brief.js";
import { markInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import { resolveModelContextAdmission } from "../../model/model-context-budget.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestCapabilityBriefEntries } from "../../request/capability-brief.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { appendRequestSteeringContext } from "../../request/request-steering-context.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import type { WorkerCapabilityCatalogGroup } from "../../orchestration/worker-capabilities/index.js";
import {
  SUPERVISOR_DECISION_MODEL_STEP,
  SUPERVISOR_DELEGATE_ROLE_IDS,
} from "./contracts.js";

type BriefOptions = Readonly<{
  allowedRoleIds?: readonly string[];
  remainingCapabilityExecutions?: number;
  remainingRoleCalls?: number;
  availableWorkerCapabilityCatalog?: readonly WorkerCapabilityCatalogGroup[];
}>;

/** Only routing opts in; neither the Worker nor later authoring is changed. */
export function buildSupervisorCapabilityBriefOptions(
  request: RequestExecutionScope,
  options: BriefOptions,
): Readonly<{
  capabilityBriefEntries?: readonly ToolAvailabilityEntry[];
  capabilityBriefBudgetMessages?: readonly ChatMessage[];
}> {
  const hasCapabilityBrief = canProjectSupervisorCapabilityBrief(options);
  if (!hasCapabilityBrief && !request.sessionArtifactPaths?.length) return {};
  const entries = hasCapabilityBrief
    ? projectSupervisorWorkerCapabilityBriefEntries({
        authority: request.executionPolicy.authority,
        entries: resolveRequestCapabilityBriefEntries(request.capabilities, options.availableWorkerCapabilityCatalog ?? []),
      })
    : undefined;
  const admission = resolveModelContextAdmission({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    ...(request.modelPreference
      ? { modelPreference: request.modelPreference }
      : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
  const instructions = (admission.invocation.instructions ?? [])
    .map((instruction) => instruction.trim())
    .filter((instruction) => instruction.length > 0);
  const calibration: ChatMessage[] = [];
  if (instructions.length > 0) {
    calibration.push({ role: "system", content: instructions.join("\n") });
  }
  const capabilityBriefBudgetMessages = appendRequestSteeringContext(
    calibration,
    resolveRequestSteeringInbox(request.requestSteering).snapshot(),
  );
  return Object.freeze({
    ...(entries === undefined ? {} : { capabilityBriefEntries: entries }),
    capabilityBriefBudgetMessages,
  });
}

function canProjectSupervisorCapabilityBrief(options: BriefOptions): boolean {
  const roles = options.allowedRoleIds ?? SUPERVISOR_DELEGATE_ROLE_IDS;
  if (!roles.includes("worker")) return false;
  return (options.availableWorkerCapabilityCatalog?.length ?? 0) > 0;
}

/** Drop optional descriptions at measured pressure, keeping the scoped routing data in place. */
export function reduceSupervisorDelegationBrief(
  messages: readonly ChatMessage[],
  minimum?: ChatMessage,
): readonly ChatMessage[] {
  const index = messages.findIndex(isCapabilityBriefMessage);
  if (index < 0 || messages[index] === minimum) return messages;
  return [...messages.slice(0, index), ...(minimum ? [minimum] : []), ...messages.slice(index + 1)];
}

/** Recheck the grant after each handoff, including a return from memory. */
export async function prepareSupervisorRoutingGuidance(
  request: RequestExecutionScope,
  entries: readonly ToolAvailabilityEntry[] | undefined,
  boundSteeringVersion: number,
): Promise<ChatMessage | undefined> {
  if (!entries?.length || !request.capabilities.provider.getDecisionReference) return;
  const reference = await request.capabilities.provider.getDecisionReference();
  request.abortSignal.throwIfAborted();
  assertBoundModelStepSteeringCurrent(resolveRequestSteeringInbox(request.requestSteering), boundSteeringVersion);
  const hint = reference?.supervisorRouting;
  if (!hint?.text || !entries.some(entry =>
    !entry.pluginName && entry.effect === "read_only" && entry.toolName === hint.toolName &&
    entry.operationId === hint.operationId && entry.catalogGroups.includes(hint.groupId)
  )) return;
  return markInvocationContextMessage({ role: "system", content: hint.text });
}

import type { ChatMessage } from "../../../model-gateway/types.js";
import { ModelInputBudgetExceededError } from "../../context/request-context-budget.js";
import { StructuredModelInvalidOutputError } from "../../model/invoke-structured-step.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { ModelOutputIncompleteError } from "../../model/provider-completion.js";
import { traceDebug } from "../../observability/debug-logger.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { SUPERVISOR_DECISION_MODEL_STEP } from "./contracts.js";
import { SupervisorResumeSkillRoutingBudgetFallback } from "./resume-skill-routing.js";
import type { runSupervisorDecision } from "./run.js";

type RoutingSource = Pick<Parameters<typeof runSupervisorDecision>[1], "call" | "skillReadHead" | "toolResults">;

const REMINDER = "The entry gate identified a request requiring action, but no tools were used. Reconsider whether execution is needed before responding.";

/** Only the additional routing invocation sees this fact. Keep it out of history and the answer. */
export function withProcedureReminder(messages: ChatMessage[], recheck?: boolean): ChatMessage[] {
  if (!recheck) return messages;
  const [policy, ...rest] = messages;
  if (policy?.role !== "system") throw new Error("supervisor_routing_policy_missing");
  return [{ ...policy, content: policy.content + "\n" + REMINDER }, ...rest];
}

/** An empty projection alone cannot prove that no tool ran. Failed attempts count too. */
function hasNoToolAttempts(request: RequestExecutionScope, source: RoutingSource) {
  const { skillReadHead: head, call, toolResults } = source;
  if (!head || toolResults.scope || toolResults.sourceRevision !== head.revision) return false;
  const state = head.state;
  return state.requestId === request.requestId && state.phase === "running" &&
    state.rootCallId === call.callId && state.activeCallId === call.callId &&
    state.capabilityExecutions.length === 0 && toolResults.results.length === 0;
}

/** Repeat only routing, once per request, for the same intent that passed the entry gate. */
export async function recheckProcedure<T extends { decision: { action: string }; steeringVersion: number }>(
  request: RequestExecutionScope,
  source: RoutingSource,
  proposed: T,
  routeAgain: () => Promise<T>,
): Promise<T> {
  if (proposed.decision.action !== "respond" || !hasNoToolAttempts(request, source)) return proposed;
  const version = proposed.steeringVersion;
  if (!request.supervisorProcedureRecheck?.take(version)) return proposed;
  const steering = resolveRequestSteeringInbox(request.requestSteering);
  const assertCurrent = () => {
    request.abortSignal.throwIfAborted();
    assertBoundModelStepSteeringCurrent(steering, version);
  };
  assertCurrent();
  const details = { requestId: request.requestId, steeringVersion: version, sourceRevision: source.toolResults.sourceRevision };
  traceDebug("runtime.supervisor", "procedure.recheck.started", details);
  try {
    const next = await routeAgain();
    assertCurrent();
    traceDebug("runtime.supervisor", "procedure.recheck.completed", { ...details, action: next.decision.action });
    return next;
  } catch (error) {
    assertCurrent();
    // Keep the already validated proposal when the optional decision itself was unusable.
    if ((error instanceof StructuredModelInvalidOutputError || error instanceof ModelOutputIncompleteError) &&
      error.modelStep === SUPERVISOR_DECISION_MODEL_STEP) {
      traceDebug("runtime.supervisor", "procedure.recheck.invalid_output", { ...details, errorType: error.name });
      return proposed;
    }
    if (!(error instanceof ModelInputBudgetExceededError || error instanceof SupervisorResumeSkillRoutingBudgetFallback)) throw error;
    traceDebug("runtime.supervisor", "procedure.recheck.over_budget", details);
    return proposed;
  }
}

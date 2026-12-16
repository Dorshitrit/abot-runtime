import type { ChatMessage } from "../../../model-gateway/types.js";
import { MODEL_STEPS, type ModelStep } from "../../../shared/model-steps.js";
import type { ModelStepContextCompactionController } from "../../model/model-step-port.js";
import type { ExecutionPolicyAuthoritySnapshot, RoleCallLedgerHead } from "../../orchestration/role-calls/contracts.js";
import { createModelStepCompactionController } from "../model-step-compaction.js";
import type { SemanticCompactionRequest } from "../semantic-compaction/generation-contracts.js";
import { hasSuperContextContract } from "../super-context-policy.js";
import { createSuperResultHandoffProjection } from "../super-result-handoff-projection.js";
import { projectWorkerDecisionEvidence } from "../super-worker-decision-evidence.js";
import { createSuperResultHandoffDigestLookup } from "../super-result-handoff-digests.js";
import { projectSuperContinuation } from "./continuation-projection.js";
import { generateSuperCompactionCandidate } from "./run.js";
import { createPlannerDependencySelection } from "../semantic-compaction/super-dependency-result-source.js";

type CompactionOptions = Parameters<
  typeof createModelStepCompactionController
>[1] & Readonly<{ plannerReportHead?: RoleCallLedgerHead; supervisorReportHead?: RoleCallLedgerHead }>;

const workerReportConsumers = new Set<ModelStep>([
  MODEL_STEPS.WORKER_DECISION, MODEL_STEPS.WORKER_EVIDENCE, MODEL_STEPS.WORKER_RESULT,
  MODEL_STEPS.CAPABILITY_CONTROLS, MODEL_STEPS.TOOL_PAYLOAD_RAW,
]);

function reportProjectionHead(options: CompactionOptions): RoleCallLedgerHead | undefined {
  if (options.call.roleId === "supervisor" &&
      (options.consumer === MODEL_STEPS.SUPERVISOR_DECISION || options.consumer === MODEL_STEPS.SUPERVISOR_RESPONSE))
    return options.supervisorReportHead;
  if (options.call.roleId === "planner" && options.consumer === MODEL_STEPS.PLANNER_DECISION)
    return options.plannerReportHead;
  const sidecar = options.superWorkerCompaction;
  if (options.call.roleId !== "worker" || !sidecar || sidecar.parentCallId === null ||
      sidecar.callId !== options.call.callId || !options.consumer || !workerReportConsumers.has(options.consumer))
    return undefined;
  return sidecar.head;
}

/** Generation follows frozen request authority; canonical projection and commit remain shared. */
export function createPolicyModelStepCompactionController(
  request: SemanticCompactionRequest,
  options: CompactionOptions,
  authority?: ExecutionPolicyAuthoritySnapshot,
): ModelStepContextCompactionController {
  if (!authority) return createModelStepCompactionController(request, options);
  if (!hasSuperContextContract(authority, "supervisor"))
    return createModelStepCompactionController(request, options);
  const head = reportProjectionHead(options);
  const matchingHead = head && head.state.requestId === request.requestId && head.revision === options.sourceRevision &&
    hasSuperContextContract(head.policy.authority, "supervisor") ? head : undefined;
  const activePlanner = options.call.roleId === "planner" && matchingHead?.state.activeCallId === options.call.callId &&
    hasSuperContextContract(matchingHead.policy.authority, "delegated.planner")
    ? matchingHead.state.calls.find(frame => frame === options.call && frame.status === "active" && frame.dependencyResultRefs.length) : undefined;
  const plannerDependencies = activePlanner && matchingHead ? createPlannerDependencySelection(matchingHead, activePlanner) : undefined;
  const recipient = matchingHead?.state.calls.find(frame => {
    if (frame.callId !== matchingHead.state.activeCallId || frame.callId !== options.call.callId ||
        frame.roleId !== options.call.roleId || frame.status !== "active") return false;
    if (frame.roleId === "supervisor") return frame.callId === matchingHead.state.rootCallId;
    if (frame.objective !== options.call.objective) return false;
    return frame === options.call || (frame.roleId === "worker" &&
      options.superWorkerCompaction?.invocationAttempt === frame.activationCount &&
      (options.call.activationCount === undefined || options.call.activationCount === frame.activationCount));
  });
  const handoff = matchingHead && recipient && createSuperResultHandoffProjection(
    matchingHead, recipient, plannerDependencies,
    createSuperResultHandoffDigestLookup(matchingHead, recipient, request.contextCompactionStore, request.prompt),
  );
  const controller = createModelStepCompactionController(
    request,
    {
      ...options, projectContinuation: projectSuperContinuation,
      superPlannerDependencies: plannerDependencies,
    },
    handoff ? params => generateSuperCompactionCandidate({
      ...params, projectSourceInput: handoff.forCompaction(params.sources),
    }) : generateSuperCompactionCandidate,
  );
  if (!handoff) return controller;
  return Object.freeze({
    ...controller,
    projectProviderMessages(messages: readonly ChatMessage[]) {
      const projected = handoff.projectProviderMessages(messages);
      if (options.consumer !== MODEL_STEPS.WORKER_DECISION) return projected;
      return projectWorkerDecisionEvidence(projected, recipient);
    },
  });
}

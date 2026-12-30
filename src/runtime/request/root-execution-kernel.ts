import { publishRootUserInteraction } from "../user-interactions/root-publication.js";
import { projectSuperWorkerDelegationSteering } from "./super-worker-steering.js";
import { prepareRootCapabilityBinding, requireRootCallFrame } from "./root-capability-binding.js";
import { captureRootCapabilityCatalog } from "./root-capability-catalog.js";
import { prepareSupervisorSkillWrite } from "./supervisor-skill-write-preparation.js";
import {
  bindRoleApprovalWait,
  isRoleApprovalWait,
} from "../orchestration/role-executors/approval-continuation.js";
import { isWorkerCapabilityApprovalWait } from "../orchestration/worker-capabilities/approval-contracts.js";
import { createEnteredChildInvocation } from "../orchestration/role-executors/child-invocation/entered-child.js";
import { nextRootPlanWorker } from "./root-plan-dispatch.js";
import { projectRootChildCompletion } from "./root-child-completion.js";
import type {
  RootActivation,
  RootCapabilityActivation,
  RootDecisionActivation,
  RootActivationAttempt,
  RootLoopControl,
  RootExecutionInput,
  RootApprovalWait,
} from "./root-execution-contracts.js";
import { finalizeInvalidRootOutput } from "./root-invalid-output.js";
import { commitSupervisorResponse } from "./root-response-commit.js";
import { projectRootTurnHistory } from "./turn-execution-receipt.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { emitRuntimeStatus } from "../events/runtime-status.js";
import { isModelStepSteeringSuperseded } from "../model/model-step-steering.js";
import {
  resolveRoleCallTransactions,
  type RoleCallFrame,
  type RoleCallLedger,
  type RoleCallLedgerHead,
  type RoleCallTransactions,
  type RoleChildReturnContext,
} from "../orchestration/role-calls/index.js";
import {
  isWorkerCapabilityOperationSupervisionLimitError,
} from "../orchestration/worker-capabilities/index.js";
import {
  runPolicyDegradedFinalization,
  projectPolicyDegradedResult,
} from "./policy-degraded-finalization.js";
import {
  type CompiledRequestExecutionPolicy,
  type RequestExecutionScope,
} from "./execution-scope.js";
import type { RequestRunnerResult } from "./result.js";
import type {
  RootContractAdapter,
  RootContractDecision,
} from "./root-contract.js";
import {
  resolveRequestSteeringInbox,
} from "./request-steering.js";
import {
  type SupervisorRootDiagnosticContext,
  traceSupervisorRootAcknowledgementPublished,
  traceSupervisorRootActivationFailed,
  traceSupervisorRootActivationStarted,
  traceSupervisorRootInvocationSuperseded,
  traceSupervisorRootResponseSuperseded,
} from "./supervisor-root-execution-diagnostics.js";
import {
  projectSupervisorFinalObservation,
  type RootObservationHandoff,
} from "./root-observation-handoff.js";
import { isRootReferenceDecision, performRootReferenceAction } from "./root-reference-action.js";
import { applyRootModelWorkPlan } from "./root-plan-update.js";
import { finalResponseMemory } from "../long-term-memory/finalization.js";
import { projectRootMemoryRecallMessage } from "../long-term-memory/recall-context.js";
import { createPlainRootAuthoredResponse } from "../orchestration/final-response/authoring-contract.js";

export type {
  RootContractCallIdentity,
  RootContractDecision,
  RootContractDecisionOutcome,
} from "./root-contract.js";
export type { CompiledRequestExecutionPolicy } from "./execution-scope.js";

export type RequestRootContractAdapter =
  RootContractAdapter<RequestExecutionScope>;

const CONTINUE_ROOT_EXECUTION = Object.freeze({
  kind: "continue" as const,
});

function isTerminalRootDecision(decision: RootContractDecision): boolean {
  return decision.action === "respond" || decision.action === "blocked";
}

export function runRootExecutionKernel(
  params: RootExecutionInput & { durableApproval: true },
): Promise<RequestRunnerResult | RootApprovalWait>;
export function runRootExecutionKernel(
  params: RootExecutionInput & { durableApproval?: false },
): Promise<RequestRunnerResult>;
export async function runRootExecutionKernel(
  params: RootExecutionInput,
): Promise<RequestRunnerResult | RootApprovalWait> {
  return new RootExecutionSession(params).run();
}

class RootExecutionSession {
  private readonly request: RequestExecutionScope;
  private readonly ledger: RoleCallLedger;
  private readonly transactions: RoleCallTransactions;
  private readonly policy: CompiledRequestExecutionPolicy;
  private readonly diagnostic: SupervisorRootDiagnosticContext;
  private readonly requestSteering: ReturnType<
    typeof resolveRequestSteeringInbox
  >;
  private resume: RoleChildReturnContext | undefined;
  private observationHandoff: RootObservationHandoff | undefined;
  private capabilityCatalog: ReturnType<typeof captureRootCapabilityCatalog> | undefined;
  private acknowledgementPublished = false;
  private titlePublished = false;

  constructor(private readonly params: RootExecutionInput) {
    this.request = params.request;
    this.ledger = params.ledger;
    this.transactions = resolveRoleCallTransactions(params.ledger);
    this.policy = params.request.executionPolicy;
    this.acknowledgementPublished =
      params.presentation?.acknowledgementPublished ?? false;
    this.titlePublished = params.presentation?.titlePublished ?? false;
    this.observationHandoff = params.presentation?.observationHandoff;
    this.diagnostic = Object.freeze({
      requestId: params.request.requestId,
      allowedRoleIds: this.policy.roleExecutors.roleIds,
    });
    this.requestSteering = resolveRequestSteeringInbox(
      params.request.requestSteering,
    );
  }

  async run(): Promise<RequestRunnerResult | RootApprovalWait> {
    if (this.params.continuation?.callers.length) {
      const child = await this.policy.roleExecutors.invokeChild(
        createEnteredChildInvocation({
          requestId: this.request.requestId,
          context: this.request,
          ledger: this.ledger,
          continuation: this.params.continuation,
        }),
      );
      if (isRoleApprovalWait(child)) return this.captureApprovalWait(child);
      const completed = projectRootChildCompletion({
        ledger: this.ledger,
        policy: this.policy,
        child,
        diagnostic: this.diagnostic,
        ...(this.observationHandoff
          ? { observationHandoff: this.observationHandoff }
          : {}),
      });
      this.resume = completed.resume;
      this.observationHandoff = completed.observationHandoff;
    }
    // Every accepted continuation reserves its next activation in the ledger.
    for (;;) {
      const control = await this.runActivation();
      if (isRoleApprovalWait(control)) return this.captureApprovalWait(control);
      if (control.kind === "complete") {
        return control.result;
      }
    }
  }

  private captureApprovalWait(
    wait: import("../orchestration/role-executors/approval-continuation.js").RoleApprovalWait,
  ): RootApprovalWait {
    if (!this.params.durableApproval)
      throw new Error("request_durable_approval_not_enabled");
    return Object.freeze({
      ...wait,
      root: Object.freeze({
        acknowledgementPublished: this.acknowledgementPublished,
        titlePublished: this.titlePublished,
        ...(this.observationHandoff
          ? { observationHandoff: this.observationHandoff }
          : {}),
      }),
    });
  }

  private async runActivation(): Promise<RootLoopControl> {
    const steeringVersion = this.requestSteering.snapshot().version;
    const attempt: RootActivationAttempt = {
      failureStage: "project_activation",
    };
    try {
      const activation = this.resolveActivation(attempt);
      const next = nextRootPlanWorker(activation, this.resume);
      if (next) return await this.invokeRole(next, next.decision, attempt);
      if (this.resume) emitSupervisorResumeStatus(this.request);
      const decisionActivation = await this.decide(activation, attempt);
      if (
        !(await this.publishImmediatePresentation(decisionActivation, attempt))
      ) {
        return CONTINUE_ROOT_EXECUTION;
      }
      attempt.failureStage = "publish_interaction";
      if (!publishRootUserInteraction(this.request, decisionActivation))
        return CONTINUE_ROOT_EXECUTION;
      return await this.executeDecision(decisionActivation, attempt);
    } catch (error: unknown) {
      if (isModelStepSteeringSuperseded(error)) {
        this.traceResponseSuperseded(
          error.boundSteeringVersion,
          "after_response",
        );
        return CONTINUE_ROOT_EXECUTION;
      }
      const invalidOutput = await finalizeInvalidRootOutput({
        request: this.request,
        ledger: this.ledger,
        expectedHead: attempt.head,
        failureStage: attempt.failureStage,
        steeringVersion,
        publishDeferredTitle: attempt.publishDeferredTitle,
        error,
      });
      if (invalidOutput) return invalidOutput;
      traceSupervisorRootActivationFailed({
        diagnostic: this.diagnostic,
        failureStage: attempt.failureStage,
        error,
        ...(attempt.head ? { head: attempt.head } : {}),
        ...(attempt.call ? { call: attempt.call } : {}),
        ...(this.resume ? { resume: this.resume } : {}),
      });
      throw error;
    }
  }

  private resolveActivation(attempt: RootActivationAttempt): RootActivation {
    const head = this.ledger.current();
    attempt.head = head;
    const callIdentity = this.policy.rootContract.projectCallIdentity(head);
    const call = requireRootCallFrame({ head, callId: callIdentity.callId });
    attempt.call = call;
    traceSupervisorRootActivationStarted({
      diagnostic: this.diagnostic,
      head,
      call,
      ...(this.resume ? { resume: this.resume } : {}),
    });
    return Object.freeze({ head, call, callIdentity });
  }

  private async decide(
    activation: RootActivation,
    attempt: RootActivationAttempt,
  ): Promise<RootDecisionActivation> {
    attempt.failureStage = "project_worker_catalog";
    this.capabilityCatalog ??= captureRootCapabilityCatalog({
      authority: this.policy.authority, roleIds: this.policy.roleExecutors.roleIds,
      getDescriptors: () => this.request.workerCapabilities.provider.getDescriptors(),
    });
    attempt.failureStage = "decide";
    const decisionToolResults = projectRequestToolResults({
      ledger: this.ledger,
      head: activation.head,
      modelStep: this.policy.rootContract.decisionModelStep,
      callId: activation.call.callId,
    });
    const decisionOutcome = await this.policy.rootContract.decide(
      this.request,
      {
        head: activation.head,
        callFrame: activation.call,
        memoryRecallMessage: projectRootMemoryRecallMessage({
          head: activation.head,
          callId: activation.call.callId,
          steeringVersion: this.requestSteering.snapshot().version,
        }),
        call: activation.callIdentity,
        toolResults: decisionToolResults,
        includeAcknowledgement:
          this.resume === undefined && !this.acknowledgementPublished,
        includeTitle:
          this.resume === undefined &&
          !this.titlePublished &&
          this.request.shouldGenerateSessionTitle,
        allowedRoleIds: this.policy.roleExecutors.roleIds,
        ...this.capabilityCatalog,
        ...(this.resume ? { resume: this.resume } : {}),
      },
    );
    const requiresFreshPresentation =
      this.policy.rootContract.deferRespondPresentation === true;
    const isTerminalDecision = isTerminalRootDecision(decisionOutcome.decision);
    return Object.freeze({
      ...activation,
      decision: decisionOutcome.decision,
      memoryCandidates: decisionOutcome.memoryCandidates,
      ...(decisionOutcome.interaction ? { interaction: decisionOutcome.interaction } : {}),
      decisionSteeringVersion: decisionOutcome.steeringVersion,
      requiresFreshPresentation,
      deferPresentation: requiresFreshPresentation && isTerminalDecision,
    });
  }

  private async publishImmediatePresentation(
    activation: RootDecisionActivation,
    attempt: RootActivationAttempt,
  ): Promise<boolean> {
    const { decision } = activation;
    if (activation.deferPresentation) {
      return true;
    }
    if (decision.title !== undefined) {
      if (
        activation.requiresFreshPresentation &&
        !this.isInvocationCurrent(activation.decisionSteeringVersion)
      ) {
        return false;
      }
      attempt.failureStage = "publish_title";
      await this.request.onSessionTitle(decision.title);
      this.titlePublished = true;
    }
    const acknowledgement = isTerminalRootDecision(decision)
      ? undefined
      : decision.acknowledgement;
    if (acknowledgement !== undefined) {
      if (
        activation.requiresFreshPresentation &&
        !this.isInvocationCurrent(activation.decisionSteeringVersion)
      ) {
        return false;
      }
      attempt.failureStage = "publish_acknowledgement";
      this.request.onAcknowledgement(acknowledgement);
      this.acknowledgementPublished = true;
      traceSupervisorRootAcknowledgementPublished({
        diagnostic: this.diagnostic,
        head: activation.head,
        call: activation.call,
        acknowledgementLength: acknowledgement.length,
      });
    }
    return true;
  }

  private async executeDecision(
    activation: RootDecisionActivation,
    attempt: RootActivationAttempt,
  ): Promise<RootLoopControl> {
    const { decision } = activation;
    if (decision.action === "prepare_skill_write") {
      attempt.failureStage = "apply_root_transition";
      const prepared = await prepareSupervisorSkillWrite({
        request: this.request, ledger: this.ledger,
        activation: { ...activation, decision }, resume: this.resume,
      });
      if (!prepared) return CONTINUE_ROOT_EXECUTION;
      activation = prepared.activation;
      this.resume = prepared.resume;
      attempt.head = activation.head;
      attempt.call = activation.call;
      return prepared.activation.decision.action === "respond"
        ? this.completeResponse(activation, prepared.activation.decision, attempt)
        : this.invokeCapabilities(activation, prepared.activation.decision, attempt);
    }
    if (decision.workPlan) {
      attempt.failureStage = "apply_root_transition";
      const updated = await applyRootModelWorkPlan({
        request: this.request,
        ledger: this.ledger,
        head: activation.head,
        call: activation.call,
        steeringVersion: activation.decisionSteeringVersion,
        update: decision.workPlan,
      });
      if (!updated) return CONTINUE_ROOT_EXECUTION;
      activation = { ...activation, ...updated };
      attempt.head = updated.head;
      attempt.call = updated.call;
    }
    if (isRootReferenceDecision(decision)) {
      attempt.failureStage = decision.action === "recall_memory" ? "recall_memory" : "apply_root_transition";
      this.resume = await performRootReferenceAction(
        this.request, this.ledger, { ...activation, decision }, this.resume,
      );
      return CONTINUE_ROOT_EXECUTION;
    }
    if (decision.action === "invoke_role") {
      return this.invokeRole(activation, decision, attempt);
    }
    if (decision.action === "reconsider_capability_selection") {
      return this.reconsiderCapabilitySelection(activation, decision, attempt);
    }
    if (decision.action === "update_capability_scope") {
      return this.updateCapabilityScope(activation, decision, attempt);
    }
    if (
      decision.action === "invoke_capability" ||
      decision.action === "invoke_capabilities"
    ) {
      return this.invokeCapabilities(activation, decision, attempt);
    }
    return this.completeResponse(activation, decision, attempt);
  }

  private async invokeRole(
    activation: RootActivation & Readonly<{ decisionSteeringVersion: number }>,
    decision: Extract<RootContractDecision, { action: "invoke_role" }>,
    attempt: RootActivationAttempt,
  ): Promise<RootLoopControl> {
    // Committed items retain their steering binding. A stale Worker yields
    // before any model or tool call, retiring the unfinished items.
    if (decision.plannerPlan?.mode !== "select" &&
        !this.isInvocationCurrent(activation.decisionSteeringVersion)) {
      return CONTINUE_ROOT_EXECUTION;
    }
    attempt.failureStage = "invoke_child";
    const child = await this.policy.roleExecutors.invokeChild({
      allowApprovalWait: true,
      requestId: this.request.requestId,
      context: this.request,
      callerCall: activation.call,
      ledger: this.ledger,
      expectedHead: activation.head,
      roleId: decision.roleId,
      objective: decision.objective,
      ...projectSuperWorkerDelegationSteering(this.request, decision.roleId, activation.decisionSteeringVersion),
      ...(decision.roleId === "worker" && decision.workerCapabilityScope
        ? { workerCapabilityScope: decision.workerCapabilityScope }
        : {}),
      ...(decision.plannerPlan ? { plannerPlan: decision.plannerPlan } : {}),
      turnCount: activation.call.activationCount,
    });
    if (isRoleApprovalWait(child)) return child;
    attempt.failureStage = "project_resume";
    const completed = projectRootChildCompletion({
      ledger: this.ledger,
      policy: this.policy,
      child,
      diagnostic: this.diagnostic,
      ...(this.observationHandoff
        ? { observationHandoff: this.observationHandoff }
        : {}),
    });
    this.resume = completed.resume;
    this.observationHandoff = completed.observationHandoff;
    return CONTINUE_ROOT_EXECUTION;
  }

  private async reconsiderCapabilitySelection(
    activation: RootActivation & Readonly<{ decisionSteeringVersion: number }>,
    decision: Extract<
      RootContractDecision,
      { action: "reconsider_capability_selection" }
    >,
    attempt: RootActivationAttempt,
  ): Promise<RootLoopControl> {
    if (!this.isInvocationCurrent(activation.decisionSteeringVersion)) {
      return CONTINUE_ROOT_EXECUTION;
    }
    attempt.failureStage = "apply_root_transition";
    const reconsidered = await this.transactions.reconsiderCapabilitySelection({
      expectedHead: activation.head,
      callId: activation.call.callId,
      invocationAttempt: activation.call.activationCount,
      steeringVersion: activation.decisionSteeringVersion,
      selection: decision.selection,
      cause: decision.cause,
    });
    if (!reconsidered.ok) {
      if (
        reconsidered.issueCode ===
          "capability_selection_supervision_limit_exceeded" ||
        reconsidered.issueCode === "role_activation_limit_exceeded"
      ) {
        return this.completeSupervisionLimit({
          head: activation.head,
          call: activation.call,
          decisionSteeringVersion: activation.decisionSteeringVersion,
          attempt,
          problem: Object.freeze({
            stage: "capability_selection_supervision",
            code: reconsidered.issueCode,
          }),
        });
      }
      throw new Error(`role_call_ledger_rejected:${reconsidered.issueCode}`);
    }
    return CONTINUE_ROOT_EXECUTION;
  }

  private async updateCapabilityScope(
    activation: RootActivation & Readonly<{ decisionSteeringVersion: number }>,
    decision: Extract<
      RootContractDecision,
      { action: "update_capability_scope" }
    >,
    attempt: RootActivationAttempt,
  ): Promise<RootLoopControl> {
    if (!this.isInvocationCurrent(activation.decisionSteeringVersion)) {
      return CONTINUE_ROOT_EXECUTION;
    }
    attempt.failureStage = "invoke_child";
    const updated = await this.transactions.updateCapabilityScope({
      expectedHead: activation.head,
      callId: activation.call.callId,
      invocationAttempt: activation.call.activationCount,
      mode: decision.mode,
      catalogGroupIds: decision.catalogGroupIds,
      ...(decision.discovery ? { discovery: decision.discovery } : {}),
    });
    if (!updated.ok) {
      throw new Error(`role_call_ledger_rejected:${updated.issueCode}`);
    }
    return CONTINUE_ROOT_EXECUTION;
  }

  private async invokeCapabilities(
    activation: RootCapabilityActivation,
    decision: Extract<
      RootContractDecision,
      { action: "invoke_capability" | "invoke_capabilities" }
    >,
    attempt: RootActivationAttempt,
  ): Promise<RootLoopControl> {
    if (!this.isInvocationCurrent(activation.decisionSteeringVersion)) {
      return CONTINUE_ROOT_EXECUTION;
    }
    attempt.failureStage = "invoke_child";
    const { head, call, binding } = await prepareRootCapabilityBinding({
      request: this.request, ledger: this.ledger, activation, decision,
    });
    attempt.head = head;
    attempt.call = call;
    try {
      const execution =
        decision.action === "invoke_capability"
          ? await binding.execute({
              capabilityId: decision.capabilityId,
              intent: decision.intent,
              ...(decision.authoringObjective
                ? { authoringObjective: decision.authoringObjective }
                : {}),
              controls: decision.controls,
            })
          : await binding.executeBatch({ invocations: decision.invocations });
      if (isWorkerCapabilityApprovalWait(execution)) {
        this.resume = undefined;
        return bindRoleApprovalWait(execution);
      }
    } catch (error: unknown) {
      if (!isWorkerCapabilityOperationSupervisionLimitError(error)) {
        throw error;
      }
      return this.completeSupervisionLimit({
        head,
        call,
        decisionSteeringVersion: activation.decisionSteeringVersion,
        attempt,
        problem: Object.freeze({
          stage: "operation_supervision",
          code: "operation_supervision_limit_exceeded",
        }),
      });
    }
    this.resume = undefined;
    return CONTINUE_ROOT_EXECUTION;
  }

  private async completeSupervisionLimit(params: {
    head: RoleCallLedgerHead;
    call: RoleCallFrame;
    decisionSteeringVersion: number;
    attempt: RootActivationAttempt;
    problem: Readonly<{
      stage: "operation_supervision" | "capability_selection_supervision";
      code:
        | "operation_supervision_limit_exceeded"
        | "capability_selection_supervision_limit_exceeded"
        | "role_activation_limit_exceeded";
    }>;
  }): Promise<RootLoopControl> {
    if (
      !this.isResponseCurrent(params.decisionSteeringVersion, "before_response")
    ) {
      return CONTINUE_ROOT_EXECUTION;
    }
    params.attempt.failureStage = "compose_response";
    const response = await runPolicyDegradedFinalization({
      request: this.request,
      maxResponseChars: params.head.policy.limits.maxResponseChars,
      input: Object.freeze({
        problem: params.problem,
        progress: null,
      }),
    });
    if (
      !this.isResponseCurrent(params.decisionSteeringVersion, "after_response")
    ) {
      return CONTINUE_ROOT_EXECUTION;
    }
    params.attempt.failureStage = "project_observation";
    const history = projectRootTurnHistory(
      this.request, params.head, params.call,
    );
    params.attempt.failureStage = "seal_response";
    this.request.abortSignal.throwIfAborted();
    if (!this.requestSteering.seal(params.decisionSteeringVersion)) {
      this.traceResponseSuperseded(params.decisionSteeringVersion, "seal");
      return CONTINUE_ROOT_EXECUTION;
    }
    params.attempt.failureStage = "commit_response";
    const output = await commitSupervisorResponse({
      transactions: this.transactions,
      expectedHead: params.head,
      callId: params.call.callId,
      response,
    });
    return Object.freeze({
      kind: "complete" as const,
      result: Object.freeze({
        ...projectPolicyDegradedResult(this.request, output),
        ...(history.finalObservation ? history : {}),
      }),
    });
  }

  private async completeResponse(
    activation: RootDecisionActivation,
    decision: Extract<RootContractDecision, { action: "respond" | "blocked" }>,
    attempt: RootActivationAttempt,
  ): Promise<RootLoopControl> {
    if (
      !this.isResponseCurrent(
        activation.decisionSteeringVersion,
        "before_response",
      )
    ) {
      return CONTINUE_ROOT_EXECUTION;
    }
    attempt.failureStage = "project_observation";
    const handoff = this.observationHandoff
      ? projectSupervisorFinalObservation(this.observationHandoff, this.resume)
      : undefined;
    attempt.publishDeferredTitle = () =>
      this.publishDeferredTitle(activation, attempt);
    attempt.failureStage = "compose_response";
    const isBlockedCompletion = decision.action === "blocked";
    const authoredResponse = isBlockedCompletion
      ? createPlainRootAuthoredResponse(decision.response)
      : await this.policy.rootContract.authorResponse(this.request, {
          responseRecommendation: decision.responseRecommendation,
          responseRecommendationOrigin: decision.responseRecommendationOrigin,
          memoryCandidates: activation.memoryCandidates,
          directResponse: decision.directResponse,
          memoryRecallMessage: projectRootMemoryRecallMessage({
            head: activation.head,
            callId: activation.call.callId,
            steeringVersion: activation.decisionSteeringVersion,
          }),
          head: activation.head,
          callFrame: activation.call,
          steeringVersion: activation.decisionSteeringVersion,
          call: activation.callIdentity,
          toolResults: projectRequestToolResults({
            ledger: this.ledger,
            head: activation.head,
            modelStep: this.policy.rootContract.responseModelStep,
            callId: activation.call.callId,
          }),
          ...(this.resume ? { resume: this.resume } : {}),
        });
    if (
      !this.isResponseCurrent(
        activation.decisionSteeringVersion,
        "after_response",
      )
    ) {
      return CONTINUE_ROOT_EXECUTION;
    }
    const history = projectRootTurnHistory(
      this.request, activation.head, activation.call, handoff,
    );
    attempt.failureStage = "seal_response";
    this.request.abortSignal.throwIfAborted();
    if (!this.requestSteering.seal(activation.decisionSteeringVersion)) {
      this.traceResponseSuperseded(activation.decisionSteeringVersion, "seal");
      return CONTINUE_ROOT_EXECUTION;
    }
    await this.publishDeferredTitle(activation, attempt);
    attempt.failureStage = "commit_response";
    const output = await commitSupervisorResponse({
      transactions: this.transactions,
      expectedHead: activation.head,
      callId: activation.call.callId,
      response: authoredResponse.finalResponse,
    });
    return Object.freeze({
      kind: "complete" as const,
      result: Object.freeze({
        output,
        ...(this.policy.authority.terminalTextMode === "exact"
          ? { outputTextMode: "exact" as const }
          : {}),
        ...(isBlockedCompletion ? { disposition: "blocked" as const } : {}),
        ...(authoredResponse.outputStopReason ? { outputStopReason: authoredResponse.outputStopReason } : {}),
        ...history,
        ...finalResponseMemory(this.request, authoredResponse.memoryCandidates),
      }),
    });
  }

  private async publishDeferredTitle(
    activation: RootDecisionActivation,
    attempt: RootActivationAttempt,
  ): Promise<void> {
    if (!activation.deferPresentation) {
      return;
    }
    if (activation.decision.title !== undefined) {
      attempt.failureStage = "publish_title";
      await this.request.onSessionTitle(activation.decision.title);
      this.titlePublished = true;
    }
  }

  private isInvocationCurrent(decisionSteeringVersion: number): boolean {
    if (this.requestSteering.isCurrent(decisionSteeringVersion)) {
      return true;
    }
    traceSupervisorRootInvocationSuperseded({
      diagnostic: this.diagnostic,
      decisionSteeringVersion,
      currentSteeringVersion: this.requestSteering.snapshot().version,
    });
    return false;
  }

  private isResponseCurrent(
    decisionSteeringVersion: number,
    phase: "before_response" | "after_response",
  ): boolean {
    if (this.requestSteering.isCurrent(decisionSteeringVersion)) {
      return true;
    }
    this.traceResponseSuperseded(decisionSteeringVersion, phase);
    return false;
  }

  private traceResponseSuperseded(
    decisionSteeringVersion: number,
    phase: "before_response" | "after_response" | "seal",
  ): void {
    traceSupervisorRootResponseSuperseded({
      diagnostic: this.diagnostic,
      decisionSteeringVersion,
      currentSteeringVersion: this.requestSteering.snapshot().version,
      phase,
    });
  }
}

function emitSupervisorResumeStatus(request: RequestExecutionScope): void {
  emitRuntimeStatus(request, {
    stage: "supervisor",
    phase: "resuming",
    message: "Processing the delegated result...",
  });
}

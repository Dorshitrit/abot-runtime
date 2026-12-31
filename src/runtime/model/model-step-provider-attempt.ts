import { modelIssueObserver } from "./model-issue-event.js";
import { getProviderParameterCapabilities } from "../../model-gateway/providers/parameter-capabilities.js";
import type { ModelGatewayInvokeResult } from "../ports.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestModelInvocationView } from "../request/contracts.js";
import type { RequestSteeringSnapshot } from "../request/request-steering.js";
import { createModelStepAbort } from "../steps/model-step-timeout.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { ModelStepInvocationInput, ModelStepOutputDiagnostics } from "./model-step-port.js";
import type { ModelStepTimeoutIdentity } from "./model-step-timeout-event.js";
import { invokeModelProvider } from "./provider-failure.js";
import { projectPromptCacheBoundary } from "./prompt-cache-boundary.js";
import { projectProviderFormat } from "./model-context-assessment.js";
import { isCompactionStep, isExplicitOutputLimit, projectOutputDiagnostics, ModelOutputIncompleteError } from "./provider-completion.js";
import { ProviderContextRecovery, type ProviderRetry } from "./provider-context-recovery.js";
import { awaitModelStepWork } from "./model-step-acceptance.js";
import { ProviderStreamRecovery } from "./provider-stream-recovery.js";

type ModelStepAttemptConstructor<T> = Readonly<{
  request: RequestModelInvocationView;
  params: ModelStepInvocationInput<T>;
  messages: ChatMessage[];
  steeringSnapshot: RequestSteeringSnapshot;
  identity: ModelStepTimeoutIdentity;
  stepAbort: ReturnType<typeof createModelStepAbort>;
  onThinking: (delta: string) => void;
  contextRecovery: ProviderContextRecovery;
  streamRecovery: ProviderStreamRecovery;
  assertCurrent(): void;
  onProviderRetry(): void;
  recoverContext?: (signal: AbortSignal, cutoff?: ModelOutputIncompleteError) => Promise<ChatMessage[]>;
  admitRetry(retry: ProviderRetry, messages: ChatMessage[], signal: AbortSignal): Promise<ChatMessage[] | undefined>;
  onContextEvent?: (name: string, extra?: Record<string, unknown>) => void;
}>;

/** Owns one provider attempt and its disposable child abort scope. */
export class ModelStepAttempt {
  readonly steeringSnapshot: RequestSteeringSnapshot;
  readonly identity: ModelStepTimeoutIdentity;

  constructor(private readonly input: ModelStepAttemptConstructor<unknown>) {
    this.steeringSnapshot = input.steeringSnapshot;
    this.identity = input.identity;
  }

  get signal(): AbortSignal {
    return this.input.stepAbort.signal;
  }

  invokeProvider() {
    const { request, params } = this.input;
    return this.input.contextRecovery.invoke<ModelGatewayInvokeResult>({
      messages: this.input.messages, signal: this.signal, recover: this.input.recoverContext,
      reconsider: signal => this.input.admitRetry({ kind: "output_limit" }, this.input.messages, signal),
      identity: { requestId: request.requestId, modelStep: params.modelStep, invocationId: this.identity.invocationId },
      onOutputRetry: (response) => {
        this.recordOutputReceived(projectOutputDiagnostics(response.text, response.meta, this.steeringSnapshot.version));
        this.input.onProviderRetry();
      },
      inspectCutoff: (response) => {
        // Failure notices already have a deterministic fallback.
        if (isCompactionStep(params.modelStep) || params.modelStep === "degraded.finalization") return undefined;
        if (!isExplicitOutputLimit(response.meta)) return undefined;
        this.input.assertCurrent();
        if (params.takeOutputRetry && !params.takeOutputRetry(response.text)) return undefined;
        return new ModelOutputIncompleteError(
          projectOutputDiagnostics(response.text, response.meta, this.steeringSnapshot.version), params.modelStep,
        );
      },
      invoke: (original) => invokeModelProvider(params.modelStep, () =>
        this.input.streamRecovery.invoke({
          signal: this.signal,
          assertCurrent: this.input.assertCurrent,
          onRetry: this.input.onProviderRetry,
          identity: { requestId: request.requestId, modelStep: params.modelStep, invocationId: this.identity.invocationId },
          streamRepetition: params.streamRepetition,
          streamsFullReasoning: getProviderParameterCapabilities(this.identity.provider).streamsFullReasoning,
          onReasoningProgress: this.input.stepAbort.recordReasoningProgress,
          onThinking: this.input.onThinking,
          invoke: async (stream, afterReasoningLoop) => {
            const instruction = afterReasoningLoop && params.reasoningRetryInstruction;
            let messages = original;
            if (instruction) {
              const retry: ProviderRetry = { kind: "reasoning_loop", instruction };
              const admitted = await awaitModelStepWork(
                () => this.input.admitRetry(retry, original, this.signal), this.signal,
              );
              this.signal.throwIfAborted();
              this.input.assertCurrent();
              messages = admitted ?? original;
            }
            return request.modelGatewayClient.invoke({
              onIssue: modelIssueObserver({ requestId: request.requestId,
                invocationId: this.identity.invocationId, modelStep: params.modelStep,
                onEvent: this.input.onContextEvent }),
              messages,
              ...projectPromptCacheBoundary({ messages, beforeMessage: params.promptCacheBoundaryBeforeMessage }),
              agentMode: request.agentMode,
              modelStep: params.modelStep,
              ...(request.reasoningPreference ? { reasoningPreference: request.reasoningPreference } : {}),
              ...(request.modelPreference
                ? { modelPreference: request.modelPreference }
                : {}),
              ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
              ...stream,
              debugRequestId: request.requestId,
              ...(request.sessionId ? { promptCacheScope: request.sessionId } : {}),
              ...projectProviderFormat(params, messages),
              ...(params.structuredOutputRepair
                ? { structuredOutputRepair: params.structuredOutputRepair }
                : {}),
            });
          },
        }),
      ),
    });
  }

  recordOutputReceived(outputDiagnostics: ModelStepOutputDiagnostics): void {
    traceDebug("runtime.model", "step.output_received", {
      requestId: this.input.request.requestId,
      modelStep: this.input.params.modelStep,
      steeringVersion: this.steeringSnapshot.version,
      ...outputDiagnostics,
    });
    if (
      outputDiagnostics.providerInputTokens !== undefined ||
      outputDiagnostics.providerOutputTokens !== undefined ||
      outputDiagnostics.providerTotalTokens !== undefined
    ) {
      this.input.onContextEvent?.("context.window.provider_usage", {
        stage: "context_window",
        phase: "provider_completed",
        requestId: this.input.request.requestId,
        invocationId: this.identity.invocationId,
        modelStep: this.input.params.modelStep,
        profileId: this.identity.profileId,
        measurement: "actual",
        source: "provider_reported",
        ...(outputDiagnostics.providerInputTokens !== undefined
          ? { inputTokens: outputDiagnostics.providerInputTokens }
          : {}),
        ...(outputDiagnostics.providerOutputTokens !== undefined
          ? { outputTokens: outputDiagnostics.providerOutputTokens }
          : {}),
        ...(outputDiagnostics.providerTotalTokens !== undefined
          ? { totalTokens: outputDiagnostics.providerTotalTokens }
          : {}),
      });
    }
  }

  dispose(): void {
    this.input.stepAbort.dispose();
  }
}

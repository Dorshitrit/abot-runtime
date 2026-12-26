import { ModelGatewayInvocationError, ModelGatewayOutputLimitError } from "../../model-gateway/client/invocation-error.js";
import type { ModelGatewayInvokeResult } from "../ports.js";
import { inheritModelGatewayUserMessage } from "../../model-gateway/client/user-message.js";
import { permitsModelContentTrace } from "../../model-gateway/observability/content-trace-policy.js";
import type { ModelStep } from "../../shared/model-steps.js";

/** A transport/provider failure bound to the model step that actually invoked it. */
export class ModelProviderFailure extends Error {
  readonly code = "model_provider_failure";
  readonly stage: string;

  constructor(
    readonly modelStep: ModelStep,
    cause: ModelGatewayInvocationError,
  ) {
    super(cause.message, { cause });
    this.name = "ModelProviderFailure";
    this.stage = `model_provider_${cause.kind}`;
    inheritModelGatewayUserMessage(this, cause);
  }
}

/** Unrecognized local faults retain their identity and existing failure path. */
export async function invokeModelProvider(
  modelStep: ModelStep,
  invoke: () => Promise<ModelGatewayInvokeResult>,
): Promise<ModelGatewayInvokeResult> {
  try {
    return await invoke();
  } catch (error: unknown) {
    // Strict transports discard provisional bytes. Only a typed terminal carries a cutoff.
    if (error instanceof ModelGatewayOutputLimitError)
      return { text: "", meta: { providerCompletionReason: error.providerCompletionReason } };
    if (!(error instanceof ModelGatewayInvocationError)) throw error;
    throw new ModelProviderFailure(modelStep, error);
  }
}

/** Retains bounded diagnostics when the failed child no longer escapes the request. */
export function projectModelProviderFailureDiagnostics(
  error: unknown,
  messages: unknown,
): Record<string, unknown> {
  if (!(error instanceof ModelProviderFailure)) return {};
  return {
    providerFailureCode: error.code,
    providerFailureStage: error.stage,
    ...(permitsModelContentTrace(error.modelStep, messages)
      ? { providerErrorPreview: error.message.slice(0, 400) }
      : { contentOmitted: true }),
  };
}

import type { ModelGatewayRequest, ResolvedModelInvocation } from "../types.js";
import { projectLlamaCppInstructions } from "../providers/llamacpp/payload.js";
import { projectOllamaEstimateInstructions } from "../providers/ollama/payload.js";

/** Instructions prepended by the chat transport, evaluated against the fallback estimator's exact messages. */
export function projectModelGatewayEstimateInstructions(
  requestBody: ModelGatewayRequest, invocation: ResolvedModelInvocation,
): readonly string[] {
  switch (invocation.profile.provider) {
    case "llamacpp": return projectLlamaCppInstructions(invocation);
    case "ollama": return projectOllamaEstimateInstructions(requestBody, invocation);
    default: return (invocation.instructions ?? []).map(line => line.trim()).filter(Boolean);
  }
}

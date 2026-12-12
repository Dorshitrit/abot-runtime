import { projectModelGatewayEstimateInstructions } from "../../model-gateway/invocation-policy.js";
import type { ChatMessage, ModelGatewayRequest, ResolvedModelInvocation } from "../../model-gateway/types.js";

/** Count transport-owned instructions without adding them to the messages passed to the gateway. */
export function projectProviderEstimateMessages(
  request: Pick<ModelGatewayRequest, "modelStep" | "modelPolicy" | "format" | "structuredOutputRepair"> &
    Readonly<{ messages: readonly ChatMessage[] }>,
  invocation: ResolvedModelInvocation,
): readonly ChatMessage[] {
  const instructions = projectModelGatewayEstimateInstructions(request, invocation);
  return instructions.length ? [{ role: "system", content: instructions.join("\n") }, ...request.messages] : request.messages;
}

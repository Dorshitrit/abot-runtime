import type { ModelGatewayClient } from "../../ports.js";
import type { ChatMessage } from "../../../model-gateway/types.js";

export type HandoffModelInput = Parameters<ModelGatewayClient["invoke"]>[0];
export type HandoffScriptCall = {
  step: HandoffModelInput["modelStep"];
  output: string | ((input: HandoffModelInput) => string);
};

export function readHandoffCapsule(
  input: HandoffModelInput,
  kind: string,
): Record<string, any> {
  for (const message of [
    ...(input.messages as readonly ChatMessage[]),
  ].reverse()) {
    try {
      const value = JSON.parse(message.content);
      if (value.kind === kind) return value;
    } catch {
      /* prose is not a capsule */
    }
  }
  throw new Error(`missing_capsule:${kind}`);
}

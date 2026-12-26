import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ModelStep } from "../../../shared/model-steps.js";
import type { RootAuthoredResponse } from "../../long-term-memory/contracts.js";
import { invokeStructuredModelStep } from "../../model/invoke-structured-step.js";
import type { ModelStepContextCompactionController, ModelStepOptionalContextProjection } from "../../model/model-step-port.js";
import type { BoundRequestModelInvocationContext } from "../../request/contracts.js";
import {
  parseRootAuthoredResponse,
  type RootFinalResponseValidator,
} from "./authoring-contract.js";
import { createRootAuthoredResponseFormat } from "./format.js";
import type { ConversationMemoryAuthoringContext } from "../../long-term-memory/conversation-authoring/context.js";

export function invokeRootAuthoredResponse(params: {
  request: BoundRequestModelInvocationContext;
  modelStep: ModelStep;
  boundSteeringVersion?: number;
  messages: ChatMessage[];
  timeoutReason: string;
  invalidOutputReason: string;
  contextCompaction?: ModelStepContextCompactionController;
  optionalContextProjection?: ModelStepOptionalContextProjection;
  maxResponseChars?: number;
  validateFinalResponse?: RootFinalResponseValidator;
  memoryAuthoringContext?: ConversationMemoryAuthoringContext;
}): Promise<RootAuthoredResponse> {
  return invokeStructuredModelStep({
    request: params.request,
    boundSteeringVersion: params.boundSteeringVersion,
    modelStep: params.modelStep,
    format: createRootAuthoredResponseFormat(params.maxResponseChars, params.memoryAuthoringContext),
    messages: params.messages,
    optionalContextProjection: params.optionalContextProjection,
    timeoutReason: params.timeoutReason,
    invalidOutputReason: params.invalidOutputReason,
    ...(params.contextCompaction
      ? { contextCompaction: params.contextCompaction }
      : {}),
    parse: (text) =>
      parseRootAuthoredResponse(text, {
        ...(params.memoryAuthoringContext ? { memoryAuthoringContext: params.memoryAuthoringContext } : {}),
        ...(params.maxResponseChars !== undefined
          ? { maxResponseChars: params.maxResponseChars }
          : {}),
        ...(params.validateFinalResponse
          ? { validateFinalResponse: params.validateFinalResponse }
          : {}),
      }),
  });
}

import { markInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ReferenceTextAction } from "../../capabilities/tool-availability.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import { resolveRequestWorkerCapabilities, type RequestExecutionScope } from "../../request/execution-scope.js";
import type { ExecutionCapabilityScope } from "./capability-scope.js";
import type { ExecutionAgentInput } from "./input.js";
import { createExecutionAgentDecisionFormat } from "./format.js";
import { resolveReferenceOperation } from "./reference-action.js";
import { projectStableExecutionDecisionFormat } from "./stable-decision-format.js";

/** The ordinary decision remains the fallback. An optional action never expands the discovered catalog. */
export function referenceDecision(
  request: RequestExecutionScope, input: ExecutionAgentInput, scope: ExecutionCapabilityScope,
  action: ReferenceTextAction | undefined, hasBoundScope: boolean,
) {
  if (!action || scope.remainingExecutions <= 0) return;
  const provider = resolveRequestWorkerCapabilities(request).provider;
  const authorized = hasBoundScope ? scope.authorizedCapabilities : provider.getDescriptors();
  const operation = resolveReferenceOperation(action, authorized, provider.getAvailableTools?.());
  if (!operation) return;
  const contract = { ...input.contract, referenceAction: action };
  const format = input.stableDecisionWire
    ? projectStableExecutionDecisionFormat(contract, input.capabilities)
    : createExecutionAgentDecisionFormat(contract);
  const live = input.liveContract;
  const guidance = markInvocationContextMessage({ role: "system", content: action.guidance });
  const expanded = live?.render(contract);
  return {
    operation, contract, format,
    project(messages: ChatMessage[]) {
      if (!live || !expanded) return [...messages, guidance];
      // Replace only the runtime-owned offer, never a message with similar text.
      return [...messages.map(message => message === live.message ? expanded : message), guidance];
    },
  };
}

/** Refinement runs only after the parser has bound a direct action to a concrete invocation. */
export function refinementCapabilities(
  input: ExecutionAgentInput, operation: CapabilityDescriptor | undefined,
) {
  const additions = [input.contract.skillRead?.reader, operation, ...(input.contract.localSearch ?? [])].filter(
    (item): item is CapabilityDescriptor => item !== undefined && !input.capabilities.some(tool => tool.capabilityId === item.capabilityId),
  );
  return additions.length ? [...input.capabilities, ...additions] : input.capabilities;
}

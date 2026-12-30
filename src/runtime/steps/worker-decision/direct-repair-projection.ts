import { markInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
import type { ModelStepContextCompactionController } from "../../model/model-step-port.js";
import type { buildWorkerDecisionInput } from "./input.js";
import { createWorkerDecisionFormat } from "./format.js";
import { createWorkerFusedDecisionFormat } from "./fused-decision-format.js";
import { projectWorkerFusedOutputContract } from "./fused-output-contract.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RequestToolResultsView } from "../../context/request-tool-results.js";
import {
  bindRequestToolResultsMessage,
  isRequestToolResultsMessageBoundToView,
} from "../../context/request-tool-results-message-binding.js";

const REPAIR_INSTRUCTIONS = [
  "repairAvailable describes a possible new attempt. When another attempt is allowed and a small change can finish the same operation, prefer repair_capability.",
  "Check for partial effects. Resolve relative targets from the working directory once.",
  "Use that executionId. In changes, correct only the listed fields. Other inputs are reused automatically.",
  "Where allowed, null keeps the original value.",
  "This requests a new execution. Only continue defers tool arguments to the next step.",
].join(" ");

/** Project the offer, instructions and matching schema together, only while the exact result is visible. */
export function withDirectWorkerRepair(
  controller: ModelStepContextCompactionController,
  input: ReturnType<typeof buildWorkerDecisionInput>,
  contract: ChatMessage,
  evidenceRefs: readonly string[],
  offerToolChange = false,
): ModelStepContextCompactionController {
  const repair = input.controlRepair;
  const direct = repair?.direct;
  if (!direct) return controller;
  const view = input.resultAuthorSource.requestToolResults;
  const selection = createWorkerDecisionFormat({
    capabilities: input.availableCapabilities,
    maxBatchCapabilityExecutions: input.maxBatchCapabilityExecutions,
    allowReturnResult: input.allowedActions.includes("return_result"),
    controlRepair: repair,
  });
  const format = createWorkerFusedDecisionFormat(selection, evidenceRefs, offerToolChange);
  const offeredContract = markInvocationContextMessage({
    role: "system", content: REPAIR_INSTRUCTIONS + "\n" + projectWorkerFusedOutputContract(selection, evidenceRefs, offerToolChange),
  });
  let delivered = false;
  return {
    ...controller,
    projectProviderMessages(messages) {
      const base = controller.projectProviderMessages?.(messages) ?? messages;
      if (!base.includes(contract) || !repair.resolve(direct.executionId)) return base;
      const message = base.find(item => isRequestToolResultsMessageBoundToView(item, view));
      if (!message) return base;
      const packet: Pick<RequestToolResultsView, "results"> = JSON.parse(message.content);
      const target = packet.results.find(row => row.executionId === direct.executionId);
      if (!target?.acceptedAction || !target.adapterResult) return base;
      const results = packet.results.map(row => row === target
        ? { ...row, repairAvailable: true, reusableFields: direct.reusableFields }
        : row);
      const marked = bindRequestToolResultsMessage(view, JSON.stringify({ ...packet, results }));
      return base.map(item => {
        if (item === contract) return offeredContract;
        return item === message ? marked : item;
      });
    },
    checkpointVariant: {
      matches: messages => messages.includes(offeredContract),
      format: () => format,
      onDelivery(included) { delivered = included; },
      wasDelivered: () => delivered,
    },
  };
}

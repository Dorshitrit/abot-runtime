import type { ToolAvailabilityEntry } from "../../capabilities/tool-types.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ToolAvailabilityOverviewGroup } from "../../plugin-sdk/tool-availability-overview.js";
import type { ModelStepContextCompactionController } from "../model/model-step-port.js";
import {
  hasCapabilityBriefDescriptions,
  isCapabilityBriefMessage,
  projectCapabilityBriefAtHeadroom,
  type CapabilityBriefProjection,
} from "./capability-brief.js";
import type { RequestContextBudget } from "./request-context-contracts.js";

export type CapabilityBriefReadmissionOptions = Readonly<{
  entries?: readonly ToolAvailabilityEntry[];
  groups: readonly ToolAvailabilityOverviewGroup[];
  retainBindings?: boolean;
  budget: RequestContextBudget;
  format?: Readonly<{ schema: unknown }>;
  additionalBudgetMessages?: readonly ChatMessage[];
}>;

/** Re-admits an existing optional brief against the current attempt's context. */
export function createCapabilityBriefReadmissionController(
  params: Readonly<{
    controller: ModelStepContextCompactionController;
    resolveOptions(): CapabilityBriefReadmissionOptions;
    onReadmitted?(projection: CapabilityBriefProjection): void;
  }>,
): ModelStepContextCompactionController {
  const { controller } = params;
  function projectBrief(messages: readonly ChatMessage[], mode: "refresh" | "reduce"): readonly ChatMessage[] {
    const index = messages.findIndex(isCapabilityBriefMessage);
    if (index < 0) return messages;
    const current = messages[index]!;
    const descriptions = hasCapabilityBriefDescriptions(current);
    const options = params.resolveOptions();
    // Refresh registry membership at the existing level; after a hard rejection, offer one lower level for measurement.
    const projection = projectCapabilityBriefAtHeadroom({
      entries: options.entries,
      groups: options.groups,
      retainBindings: options.retainBindings,
      includeDescriptions: mode === "refresh" && descriptions,
      headroom: mode === "reduce" && !descriptions ? 0 : Number.MAX_SAFE_INTEGER,
      tokenEstimation: options.budget.tokenEstimation,
    });
    if (projection.message?.content === current.content) return messages;
    params.onReadmitted?.(projection);
    return [
      ...messages.slice(0, index),
      ...(projection.message ? [projection.message] : []),
      ...messages.slice(index + 1),
    ];
  }
  return Object.freeze({
    ...controller,
    project(messages) {
      const base = controller.project(messages);
      const canonical = projectBrief(base, "refresh");
      return canonical === base ? base : [...canonical];
    },
    projectForCompaction(messages) {
      const base = controller.projectForCompaction?.(messages) ?? messages;
      return projectBrief(base, "reduce");
    },
  });
}

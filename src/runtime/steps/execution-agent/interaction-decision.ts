import {
  USER_INTERACTION_TEXT_MAX_LENGTH,
  type UserInteractionProposal,
} from "../../user-interactions/contracts.js";
import type {
  ExecutionAgentDecisionContractOptions,
  ExecutionAgentDecisionParseResult,
} from "./contracts.js";
import { READ_RESULT_LINES_ACTION, SEARCH_RESULT_TEXT_ACTION } from "./result-range-contract.js";

const INTERACTION_ACTIONS = new Set([
  "search_tools", "search_local_data", "recall_memory", "read_skills",
  "invoke_capability", "invoke_capabilities", "invoke_planner", "invoke_auditor",
]);

function canAttachExecutionInteraction(action: unknown, referenceAction?: string): boolean {
  return typeof action === "string" && (action === referenceAction || INTERACTION_ACTIONS.has(action));
}

function isEmptyUpdate(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") return !value.trim();
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value !== "object") return false;
  const proposal = value as Record<string, unknown>;
  if (Object.keys(proposal).some(key => key !== "kind" && key !== "text")) return false;
  if (proposal.kind != null && proposal.kind !== "message") return false;
  return proposal.text == null || (typeof proposal.text === "string" && !proposal.text.trim());
}

/** These decisions stay inside the agent and have no user-facing delivery step. */
function isInternalObservation(action: unknown): boolean {
  return action === READ_RESULT_LINES_ACTION || action === SEARCH_RESULT_TEXT_ACTION || action === "run_notes";
}

function nullableInteractionSchema(): Record<string, unknown> {
  return {
    anyOf: [
      { type: "null" },
      {
        type: "object", additionalProperties: false,
        properties: {
          kind: { type: "string", enum: ["message"] },
          text: { type: "string", minLength: 1, maxLength: USER_INTERACTION_TEXT_MAX_LENGTH },
        },
        required: ["kind", "text"],
      },
    ],
  };
}

/** Stable formats can share the message schema when several actions offer it. */
export function addExecutionInteractionSchemas(
  variants: readonly Record<string, unknown>[],
  enabled: boolean,
  definitions?: Record<string, unknown>,
  referenceAction?: string,
): readonly Record<string, unknown>[] {
  if (!enabled) return variants;
  const carriers = new Set(variants.filter((variant) => {
    const { action } = variant.properties as { action: { enum: readonly unknown[] } };
    return canAttachExecutionInteraction(action.enum[0], referenceAction);
  }));
  if (!carriers.size) return variants;
  let interaction = nullableInteractionSchema();
  if (definitions && carriers.size > 1) {
    definitions.interaction = interaction;
    interaction = { $ref: "#/$defs/interaction" };
  }
  return variants.map((variant) => carriers.has(variant) ? {
    ...variant,
    properties: { ...(variant.properties as Record<string, unknown>), interaction },
    required: [...(variant.required as readonly string[]), "interaction"],
  } : variant);
}

export function parseDecisionWithInteraction(
  record: Record<string, unknown>,
  options: ExecutionAgentDecisionContractOptions,
  parseAction: (
    action: Record<string, unknown>,
    options: ExecutionAgentDecisionContractOptions,
  ) => ExecutionAgentDecisionParseResult,
): ExecutionAgentDecisionParseResult {
  if (!Object.hasOwn(record, "interaction")) return parseAction(record, options);
  const { interaction: proposal, ...action } = record;
  if (isEmptyUpdate(proposal) || isInternalObservation(record.action)) return parseAction(action, options);
  if (options.allowUserInteraction !== true)
    return rejectInteraction("User interactions are unavailable for this decision.");
  if (!canAttachExecutionInteraction(record.action, options.referenceAction?.name))
    return rejectInteraction("Only an action offering interaction may include a user update.");
  const interaction = parseMessageProposal(proposal);
  if (!interaction)
    return rejectInteraction("interaction must be null or one bounded message with kind and text.");
  const parsed = parseAction(action, options);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    decision: Object.freeze({ ...parsed.decision, interaction }),
  };
}

function parseMessageProposal(value: unknown): UserInteractionProposal | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 2) return undefined;
  if (record.kind !== "message") return undefined;
  if (typeof record.text !== "string") return undefined;
  if (!record.text.trim()) return undefined;
  if (record.text.length > USER_INTERACTION_TEXT_MAX_LENGTH) return undefined;
  return Object.freeze({ kind: "message", text: record.text });
}

function rejectInteraction(message: string): ExecutionAgentDecisionParseResult {
  return {
    ok: false, stage: "domain_parser",
    issues: [{
      code: "execution_agent_interaction_invalid",
      path: "decision.interaction", message,
    }],
  };
}

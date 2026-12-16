import { readStructuredDecisionEnvelope } from "../../model/structured-decision-envelope.js";
import {
  USER_INTERACTION_TEXT_MAX_LENGTH,
  type UserInteractionProposal,
} from "../../user-interactions/contracts.js";
import type {
  ExecutionAgentDecisionContractOptions,
  ExecutionAgentDecisionParseResult,
} from "./contracts.js";

const INTERACTION_ACTIONS = new Set([
  "search_tools", "recall_memory", "read_skills",
  "invoke_capability", "invoke_capabilities", "invoke_planner", "invoke_auditor",
]);

function canAttachExecutionInteraction(action: unknown, referenceAction?: string): boolean {
  return typeof action === "string" && (action === referenceAction || INTERACTION_ACTIONS.has(action));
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
  text: string,
  options: ExecutionAgentDecisionContractOptions,
  parseAction: (
    text: string,
    options: ExecutionAgentDecisionContractOptions,
  ) => ExecutionAgentDecisionParseResult,
): ExecutionAgentDecisionParseResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text.trim());
  } catch {
    return parseAction(text, options);
  }
  const record = readStructuredDecisionEnvelope(decoded);
  if (!record || !Object.hasOwn(record, "interaction"))
    return parseAction(text, options);
  if (options.allowUserInteraction !== true)
    return rejectInteraction("User interactions are unavailable for this decision.");
  if (!canAttachExecutionInteraction(record.action, options.referenceAction?.name))
    return rejectInteraction("Only a nonterminal execution action may include interaction.");
  const interaction = record.interaction === null
    ? undefined
    : parseMessageProposal(record.interaction);
  if (record.interaction !== null && !interaction)
    return rejectInteraction("interaction must be null or one bounded message with kind and text.");
  const { interaction: _proposal, ...action } = record;
  const parsed = parseAction(JSON.stringify({ decision: action }), options);
  if (!parsed.ok) return parsed;
  if (!interaction) return parsed;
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

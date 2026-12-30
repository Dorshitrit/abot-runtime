import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import {
  createStructuredDecisionEnvelopeSchema,
  readStructuredDecisionEnvelope,
  structuredDecisionVariantSchemaPath,
} from "../../model/structured-decision-envelope.js";
import {
  selectSupervisorDecisionRoles,
  type SupervisorDelegateRoleId,
  type SupervisorRoutingDecisionParseResult,
} from "./contracts.js";
import { traceSupervisorDecisionRejected, traceSupervisorEnvelopeAccepted } from "./diagnostics.js";
import { createSupervisorDecisionFormat } from "./format.js";
import { parseSupervisorDecisionOutput } from "./parser.js";

type CanonicalParserOptions = NonNullable<Parameters<typeof parseSupervisorDecisionOutput>[1]>;
export type SupervisorDelegationOptions = Pick<CanonicalParserOptions, "allowedRoleIds" | "remainingRoleCalls" | "allowMemoryRecall" | "availableWorkerCapabilityCatalog">;

/** Initial delegation offers Worker, ordered plans and eligible root recall, never tools or response. */
export function createSupervisorDelegationFormat(
  options: SupervisorDelegationOptions = {},
): ModelGatewayJsonSchemaFormat {
  const canonical = createSupervisorDecisionFormat(canonicalDelegationOptions(options));
  const decision = (canonical.schema.properties as Record<string, unknown>).decision as Record<string, unknown>;
  const canonicalVariants = (decision.anyOf as Record<string, unknown>[] | undefined) ?? [decision];
  const variants = canonicalVariants.slice(1);
  if (!hasDelegationActions(variants)) throw new Error("supervisor_delegation_actions_unavailable");
  return {
    ...canonical,
    name: "supervisor_delegation",
    schema: createStructuredDecisionEnvelopeSchema(variants),
    postValidatedSchemaConstraints: rebaseDelegationConstraints(canonical, canonicalVariants.length),
  };
}

export function parseSupervisorDelegationOutput(
  text: string,
  options: CanonicalParserOptions = {},
): SupervisorRoutingDecisionParseResult {
  const response = readForbiddenDelegationResponse(text);
  if (response) {
    const issues = [{
      code: "supervisor_delegation_action_invalid", path: "decision.action",
      message: "Choose an offered delegation action; respond belongs to the preceding gate.",
    }];
    if (options.diagnostic) {
      traceSupervisorEnvelopeAccepted({
        diagnostic: options.diagnostic, outputLength: text.length, keyCount: Object.keys(response).length,
      });
      traceSupervisorDecisionRejected({ diagnostic: options.diagnostic, selectedAction: "respond", issues });
    }
    return { ok: false, stage: "domain_parser", issues };
  }
  return parseSupervisorDecisionOutput(text, {
    ...canonicalDelegationOptions(options),
    ...(options.diagnostic ? { diagnostic: options.diagnostic } : {}),
  });
}

export function selectInitialDelegationRoles(registered?: readonly SupervisorDelegateRoleId[]) {
  return selectSupervisorDecisionRoles(registered).filter(role => role === "worker");
}

function canonicalDelegationOptions(options: SupervisorDelegationOptions) {
  const allowedRoleIds = selectInitialDelegationRoles(options.allowedRoleIds);
  const canRecallBeforeDelegation = options.allowMemoryRecall === true && allowedRoleIds.includes("worker");
  return {
    allowMemoryRecall: canRecallBeforeDelegation,
    remainingRoleCalls: options.remainingRoleCalls,
    allowSkillAuthoring: false,
    allowedRoleIds,
    availableWorkerCapabilityCatalog: allowedRoleIds.includes("worker")
      ? (options.availableWorkerCapabilityCatalog ?? []) : [],
    includeAcknowledgement: false,
    includeTitle: false,
    includeResponseRecommendation: false,
  };
}

function hasDelegationActions(variants: readonly Record<string, unknown>[]): boolean {
  return variants.length > 0;
}

function readForbiddenDelegationResponse(text: string): Record<string, unknown> | undefined {
  try {
    const record = readStructuredDecisionEnvelope(JSON.parse(text));
    return record?.action === "respond" ? record : undefined;
  } catch {
    return undefined;
  }
}

function rebaseDelegationConstraints(
  canonical: ModelGatewayJsonSchemaFormat,
  canonicalVariantCount: number,
): NonNullable<ModelGatewayJsonSchemaFormat["postValidatedSchemaConstraints"]> {
  return (canonical.postValidatedSchemaConstraints ?? []).map((constraint) => {
    const originalIndex = Array.from({ length: canonicalVariantCount }, (_, index) => index)
      .find((index) => constraint.path.startsWith(`${structuredDecisionVariantSchemaPath(index, canonicalVariantCount)}/`));
    if (!isDelegationConstraintIndex(originalIndex)) throw new Error("supervisor_delegation_constraint_invalid");
    const originalPrefix = structuredDecisionVariantSchemaPath(originalIndex, canonicalVariantCount);
    const delegationPrefix = structuredDecisionVariantSchemaPath(originalIndex - 1, canonicalVariantCount - 1);
    return { ...constraint, path: delegationPrefix + constraint.path.slice(originalPrefix.length) };
  });
}

function isDelegationConstraintIndex(index: number | undefined): index is number {
  return index !== undefined && index > 0;
}

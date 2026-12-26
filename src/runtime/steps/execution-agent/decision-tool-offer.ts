import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import { relatedToolReads, type ToolSearchReference } from "../../capabilities/tool-availability.js";
import type { RequestContextBudget } from "../../context/request-context-contracts.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import type { CapabilityDescriptor } from "../../orchestration/capability-adapters/index.js";
import type { RoleCallFrame, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { partitionExecutionCapabilityControls } from "./capability-controls-partition.js";
import { requiresExecutionOperationObjective } from "./capability-invocation-contract.js";
import type { ExecutionCapabilityScope } from "./capability-scope.js";
import type { ExecutionDecisionGuidance } from "./decision-guidance.js";

// Only idle operations fully prepared in the decision share this budget.
const IDLE_TOOL_WINDOW_SHARE = 1 / 16;

type DecisionOfferInput = Readonly<{
  call: Pick<RoleCallFrame, "callId" | "activationCount" | "capabilityDiscovery">;
  executions: readonly Pick<RoleCapabilityExecution, "callId" | "invocationAttempt" | "capabilityId" | "status">[];
  metadata?: readonly ToolAvailabilityEntry[];
  search?: ToolSearchReference;
  guidance: readonly ExecutionDecisionGuidance[];
  budget: Pick<RequestContextBudget, "contextWindowTokens" | "tokenEstimation">;
}>;

type Discovery = NonNullable<RoleCallFrame["capabilityDiscovery"]>;

// The reducer replaces the immutable offer on every search. A planner or memory
// step can advance the activation without issuing a new offer. Never reopen the
// same contracts just because that step intervened. No tool authority lives here.
const consumedOffers = new WeakSet<Discovery>();

function requiresSeparatePreparation(tool: CapabilityDescriptor): boolean {
  const partition = partitionExecutionCapabilityControls(tool);
  if (!partition.ok) throw new Error("execution_agent_capabilities_invalid");
  return requiresExecutionOperationObjective(partition.value, tool.requiresPayloadAuthoringObjective);
}

function activeOperations(scope: ExecutionCapabilityScope, input: DecisionOfferInput, offer: Discovery) {
  const { call, executions, metadata, search } = input;
  const settled = executions.filter(item => item.callId === call.callId && item.status === "settled");
  const eligible = new Set(scope.capabilities.map(tool => tool.capabilityId));
  const active = new Set(settled.map(item => item.capabilityId).filter(id => eligible.has(id)));
  // A new search gets its full matches, even when some were indexed before.
  const afterExecution = settled.some(item => item.invocationAttempt === call.activationCount - 1);
  if (afterExecution) consumedOffers.add(offer);
  const fresh = !offer.lastMiss && !consumedOffers.has(offer);
  const latest = new Set(fresh ? offer.capabilityIds.slice(0, offer.latestMatchCount) : []);
  for (const tool of scope.capabilities) {
    if (latest.has(tool.capabilityId) || requiresSeparatePreparation(tool)) active.add(tool.capabilityId);
  }
  const reads = relatedToolReads(metadata, search);
  // Each eligible companion read is included at most once.
  for (const id of active) {
    const read = reads.get(id);
    if (read && eligible.has(read)) active.add(read);
  }
  return active;
}

function idleToolsFit(tools: readonly CapabilityDescriptor[], input: DecisionOfferInput): boolean {
  const { budget, guidance } = input;
  const instructions = new Map(guidance.map(entry => [entry.capabilityId, entry.guidance]));
  const limit = Math.floor(budget.contextWindowTokens * IDLE_TOOL_WINDOW_SHARE);
  let cost = 0;
  for (const tool of tools) {
    cost += estimateTextTokens(JSON.stringify(tool.controls), budget.tokenEstimation);
    cost += estimateTextTokens(instructions.get(tool.capabilityId) ?? "", budget.tokenEstimation);
    if (cost > limit) return false;
  }
  return true;
}

/** Project only the live EA contract. The ledger and approval binding keep the original scope. */
export function projectDecisionToolOffer(scope: ExecutionCapabilityScope, input: DecisionOfferInput): ExecutionCapabilityScope {
  if (!input.call.capabilityDiscovery || !scope.capabilities.length) return scope;
  const active = activeOperations(scope, input, input.call.capabilityDiscovery);
  const idle = scope.capabilities.filter(tool => !active.has(tool.capabilityId));
  if (!idle.length || idleToolsFit(idle, input)) return scope;
  return {
    ...scope,
    capabilities: scope.capabilities.filter(tool => active.has(tool.capabilityId)),
    indexedToolIds: idle.map(tool => tool.capabilityId),
  };
}

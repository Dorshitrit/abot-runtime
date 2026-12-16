import { agentTablesContract, isRequestOnlyTableResult } from "./agent-tables/tool-contract.js";
import { codeModeContract } from "./code-mode/tool-contract.js";
import { informationBasketToolContract } from "./information-basket/tool-contract.js";
import type { ToolNormalInvocationContract, ToolNormalInvocationOperation } from "../../capabilities/tool-types.js";
import { schedulingToolContract } from "./scheduling/tool-contract.js";
import { automationModelToolContract } from "./automations/model-tool-contract.js";
import { automationBuilderToolContract } from "./automation-builder/tool-contract.js";
import { knowledgeSkillsToolContract } from "./knowledge-skills/tool-contract.js";

type CoreToolContract = Readonly<{
  name: string;
  normalInvocation: ToolNormalInvocationContract;
  readApproval: "request_policy" | "automatic";
  requestOnlyResult?(controls: Readonly<Record<string, unknown>>): boolean;
}>;

function coreToolContract(
  name: string,
  normalInvocation: ToolNormalInvocationContract,
  readApproval: CoreToolContract["readApproval"] = "request_policy",
  requestOnlyResult?: CoreToolContract["requestOnlyResult"],
): CoreToolContract {
  return Object.freeze({ name, normalInvocation, readApproval, requestOnlyResult });
}

/** One source for native definitions and their reserved plugin identities. */
export const CORE_TOOL_CONTRACTS = Object.freeze({
  codeMode: coreToolContract("code_mode", codeModeContract),
  informationBasket: coreToolContract("information_basket", informationBasketToolContract, "automatic"),
  skills: coreToolContract("abot_skills", knowledgeSkillsToolContract, "automatic"),
  agentTables: coreToolContract("agent_tables", agentTablesContract, "request_policy", isRequestOnlyTableResult),
  scheduling: coreToolContract("schedules", schedulingToolContract),
  automations: coreToolContract("automations", automationModelToolContract),
  automationBuilder: coreToolContract("automation_builder", automationBuilderToolContract),
});

const coreTools = Object.values(CORE_TOOL_CONTRACTS);
const coreToolNames: ReadonlySet<string> = new Set(coreTools.map(({ name }) => name));
const coreByOperation: ReadonlyMap<string, CoreToolContract> = new Map(coreTools.flatMap(
  core => core.normalInvocation.operations.map(({ operationId }) => [operationId, core] as const),
));

/** A settled execution retains its policy even if approval resume no longer grants this tool. */
export function isRequestOnlyToolResult(operationId: string, controlsJson: string): boolean {
  return coreByOperation.get(operationId)?.requestOnlyResult?.(JSON.parse(controlsJson)) ?? false;
}

/** Core policy only; public plugins cannot opt out of request approval. */
export function isCoreToolAutomaticRead(
  toolName: string,
  operation: Pick<ToolNormalInvocationOperation, "operationId" | "effect">,
): boolean {
  const core = coreTools.find(({ name }) => name === toolName);
  if (core?.readApproval !== "automatic") return false;
  if (operation.effect !== "read_only") return false;
  return core.normalInvocation.operations.some((candidate) =>
    candidate.operationId === operation.operationId && candidate.effect === "read_only",
  );
}

export function hasCoreToolContractCollision(
  capabilities: Readonly<Record<string, {
    operations: Readonly<Record<string, unknown>>;
  }>>,
): boolean {
  for (const [name, capability] of Object.entries(capabilities)) {
    const hasReservedToolName = coreToolNames.has(name);
    if (hasReservedToolName) return true;
    const hasReservedOperationId = Object.keys(capability.operations)
      .some((operationId) => coreByOperation.has(operationId));
    if (hasReservedOperationId) return true;
  }
  return false;
}

import { chatAttachmentsContract } from "./chat-attachments/tool-contract.js";
import { sessionHistoryContract, sessionHistorySearch } from "./session-history/tool-contract.js";
import { agentTablesContract, appendTableRows, isRequestOnlyTableResult } from "./agent-tables/tool-contract.js";
import { tableHistoryProjection } from "./agent-tables/history-projection.js";
import { informationBasketToolContract } from "./information-basket/tool-contract.js";
import type { ToolNormalInvocationContract, ToolNormalInvocationOperation } from "../../capabilities/tool-types.js";
import { scheduleTargetOperations, schedulingModelInput, schedulingToolContract } from "./scheduling/tool-contract.js";
import { automationModelToolContract } from "./automations/model-tool-contract.js";
import { automationBuilderToolContract } from "./automation-builder/tool-contract.js";
import { knowledgeSkillsToolContract } from "./knowledge-skills/tool-contract.js";

type CoreToolContract = Readonly<{
  name: string;
  normalInvocation: ToolNormalInvocationContract;
  readApproval: "request_policy" | "automatic";
  delegationDescription?: string;
  standaloneDelegatedOperationIds?: readonly string[];
  operationSearchTerms?: ReadonlyMap<string, string>;
  localTextSearch?: Readonly<{
    operationId: string;
    recallGuidance?: string;
    matchGuidance?(matches: readonly unknown[]): string | undefined;
  }>;
  relatedReads?: ReadonlyMap<string, string>;
  modelInput?(operation: ToolNormalInvocationOperation): ToolNormalInvocationOperation["input"];
  requestOnlyResult?(controls: Readonly<Record<string, unknown>>): boolean;
  history?: Readonly<{ content(text: string): string; target(text: string): string }>;
}>;

function coreToolContract(
  name: string,
  normalInvocation: ToolNormalInvocationContract,
  options: Partial<Omit<CoreToolContract, "name" | "normalInvocation">> = {},
): CoreToolContract {
  return Object.freeze({ name, normalInvocation, ...options, readApproval: options.readApproval ?? "request_policy" });
}

/** One source for native definitions and their reserved plugin identities. */
export const CORE_TOOL_CONTRACTS = Object.freeze({
  chatAttachments: coreToolContract("chat_attachments", chatAttachmentsContract, {
    requestOnlyResult: () => true,
    relatedReads: new Map([["list_chat_attachments", "read_attachment"]]),
    operationSearchTerms: new Map([["read_attachment", "uploaded file document PDF DOCX PPTX XLSX CSV text"]]),
  }),
  informationBasket: coreToolContract("information_basket", informationBasketToolContract, { readApproval: "automatic" }),
  skills: coreToolContract("abot_skills", knowledgeSkillsToolContract, {
    readApproval: "automatic",
    operationSearchTerms: new Map([["list_skills", "procedures"]]),
  }),
  agentTables: coreToolContract("agent_tables", agentTablesContract, {
    requestOnlyResult: isRequestOnlyTableResult, history: tableHistoryProjection,
    standaloneDelegatedOperationIds: [appendTableRows.operationId],
  }),
  sessionHistory: coreToolContract("session_history", sessionHistoryContract, {
    requestOnlyResult: () => true,
    localTextSearch: sessionHistorySearch,
    operationSearchTerms: new Map([["search_sessions", "previous chat history messages remember recall sessions"]]),
    relatedReads: new Map([["search_sessions", "read_session"], ["read_session", "search_sessions"]]),
  }),
  scheduling: coreToolContract("schedules", schedulingToolContract, {
    modelInput: schedulingModelInput,
    operationSearchTerms: new Map([
      ["create_timer", "countdown"],
      ["create_once", "one single"],
      ["create_interval", "periodic"],
      ["create_daily", "day everyday"],
      ["create_weekly", "week"],
      ["create_monthly", "month"],
      ["list", "show view upcoming"],
      ["get", "history"],
      ["update_timer", "reschedule countdown"],
      ["update_once", "reschedule one single"],
      ["update_interval", "reschedule periodic"],
      ["update_daily", "reschedule day everyday"],
      ["update_weekly", "reschedule week"],
      ["update_monthly", "reschedule month"],
      ["set_schedule_reasoning", "thinking"],
      ["pause", "suspend disable recurring"],
      ["resume", "reactivate unpause"],
      ["cancel", "remove delete stop"],
      ["run_now", "trigger immediately"],
    ]),
    relatedReads: new Map(scheduleTargetOperations.map(operation => [operation.operationId, "list"])),
    delegationDescription: "Run tasks and reminders once or on a recurring schedule. Calendar events belong to calendar tools.",
  }),
  automations: coreToolContract("automations", automationModelToolContract, {
    operationSearchTerms: new Map([
      ["list_drafts", "saved"],
      ["read_draft", "workflow"],
      ["validate_draft", "workflow"],
    ]),
  }),
  automationBuilder: coreToolContract("automation_builder", automationBuilderToolContract, {
    operationSearchTerms: new Map([
      ["create_automation_draft", "build workflow"],
      ["apply_automation_draft_changes", "edit workflow"],
    ]),
  }),
});

const coreTools = Object.values(CORE_TOOL_CONTRACTS);
// Retired identities can still occur in saved requests. Never rebind them to a plugin.
const coreToolNames: ReadonlySet<string> = new Set(["code_mode", ...coreTools.map(({ name }) => name)]);
const coreByOperation: ReadonlyMap<string, CoreToolContract> = new Map([
  ...coreTools.flatMap(core => core.normalInvocation.operations.map(({ operationId }) => [operationId, core] as const)),
  // Reserve delegated-only identities without offering extra operations to EA.
  ...coreTools.flatMap(core => (core.standaloneDelegatedOperationIds ?? []).map(id => [id, core] as const)),
]);

/** Operations needing a dedicated Controls reference must be selected individually. */
export function canBatchDelegatedOperation({ capabilityId }: Readonly<{ capabilityId: string }>): boolean {
  return !coreByOperation.get(capabilityId)?.standaloneDelegatedOperationIds?.includes(capabilityId);
}

function coreOperationOwner(toolName: string, operationId: string) {
  const core = coreByOperation.get(operationId);
  if (core?.name !== toolName) return undefined;
  return core;
}

/** Only the native owner of an offered operation can describe it for delegation. */
export function coreToolDelegationDescription(toolName: string, operationId: string): string | undefined {
  return coreOperationOwner(toolName, operationId)?.delegationDescription;
}

export function coreToolSearchTerms(toolName: string, operationId: string): string | undefined {
  return coreOperationOwner(toolName, operationId)?.operationSearchTerms?.get(operationId);
}

export function coreLocalTextSearch(toolName: string, operationId: string) {
  const search = coreOperationOwner(toolName, operationId)?.localTextSearch;
  return search?.operationId === operationId ? search : undefined;
}

export function coreToolRelatedRead(toolName: string, operationId: string): string | undefined {
  return coreOperationOwner(toolName, operationId)?.relatedReads?.get(operationId);
}

/** The execution contract stays intact for calls already awaiting approval. */
export function projectCoreModelInput(toolName: string, operation: ToolNormalInvocationOperation) {
  const core = coreOperationOwner(toolName, operation.operationId);
  return core?.modelInput?.(operation) ?? operation.input;
}

/** A settled execution retains its policy even if approval resume no longer grants this tool. */
export function isRequestOnlyToolResult(operationId: string, controlsJson: string): boolean {
  return coreByOperation.get(operationId)?.requestOnlyResult?.(JSON.parse(controlsJson)) ?? false;
}

/** Compacted receipts retain the reserved operation ID but no adapter. */
export function coreToolHistoryProjection(operationId: unknown, toolName?: string) {
  if (typeof operationId !== "string") return undefined;
  const owner = toolName === undefined ? coreByOperation.get(operationId) : coreOperationOwner(toolName, operationId);
  return owner?.history;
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
      .some((operationId) => operationId === "run_code_mode" || coreByOperation.has(operationId));
    if (hasReservedOperationId) return true;
  }
  return false;
}

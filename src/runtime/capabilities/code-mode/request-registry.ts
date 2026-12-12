import type { RegisteredToolNormalInvocation, ToolModuleDeclaration } from "../../../capabilities/tool-types.js";
import { matchesToolSelectionId } from "../../../shared/tool-selection.js";
import type { PluginCommandSandbox } from "../../../plugin-contract/command-sandbox.js";
import type { RuntimeModelPluginConfig } from "../../config/model-plugin-config.js";
import type { RuntimeConfig, ToolPermissionMode, ToolRegistry } from "../../ports.js";
import type { RequestCapabilityCompositionView } from "../../request/execution-scope.js";
import { createConfiguredCommandSandbox } from "../../command-sandbox/configured.js";
import { WORKER_CAPABILITY_COUNT_MAX } from "../../orchestration/worker-capabilities/contracts.js";
import { createConfiguredToolRegistry } from "../configured-tool-registry.js";
import { discoverToolOperations } from "../tool-operation-discovery.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import type { CodeModeOperationSpec } from "../tool-availability.js";
import { CodeModeApprovalRequired, createCodeModeBroker, selectCodeModeRegistrations } from "./broker.js";
import { runCodeModeScript } from "./guest.js";

type CodeModeRequest = Readonly<{
  registry: ToolRegistry;
  request: RequestCapabilityCompositionView;
  modelPlugins?: RuntimeModelPluginConfig;
  runtimeConfig?: RuntimeConfig;
  executionPolicy?: string;
  scheduled?: boolean;
}>;

function availableScriptOperations(registry: ToolRegistry, mode: ToolPermissionMode) {
  const native = registry.getDefinition(CORE_TOOL_CONTRACTS.codeMode.name);
  if (!native || native.pluginName) return [];
  return selectCodeModeRegistrations(registry, mode).flatMap(entry => entry.contract.operations);
}

export function getCodeModeOperationIds(registry: ToolRegistry, mode: ToolPermissionMode): readonly string[] {
  return availableScriptOperations(registry, mode).map(operation => operation.operationId);
}

/** Read original contracts from this request's effective tool registry, in the selected order. */
export function getCodeModeOperationSpecs(registry: ToolRegistry, mode: ToolPermissionMode,
  operationIds: readonly string[]): readonly CodeModeOperationSpec[] {
  const available = new Map(availableScriptOperations(registry, mode).map(operation => [operation.operationId, operation]));
  return [...new Set(operationIds)].flatMap(operationId => {
    const operation = available.get(operationId);
    return operation ? [{ operationId, input: operation.input,
      ...(operation.resultDataSchema ? { resultDataSchema: operation.resultDataSchema } : {}) }] : [];
  });
}

function canOfferCodeMode(input: CodeModeRequest): boolean {
  if (input.modelPlugins?.codeMode !== true) return false;
  if (input.executionPolicy !== "execution-agent-v1") return false;
  if (input.scheduled || input.request.effectPersistence) return false;
  const denied = [...(input.modelPlugins.deny ?? []), ...(input.runtimeConfig?.plugins?.deny ?? [])];
  return !denied.some(selector => matchesToolSelectionId("", CORE_TOOL_CONTRACTS.codeMode.name, selector));
}

function hasRoomForCodeMode(registrations: readonly RegisteredToolNormalInvocation[]): boolean {
  const directCount = registrations.reduce((count, entry) => count + entry.contract.operations.length, 0);
  return directCount + CORE_TOOL_CONTRACTS.codeMode.normalInvocation.operations.length <= WORKER_CAPABILITY_COUNT_MAX;
}

/** Advertise in the groups that own eligible operations. The execution grant is bound later to the active EA call. */
export function bindCodeModeRegistry(input: CodeModeRequest): ToolRegistry {
  const { registry, runtimeConfig } = input;
  if (!runtimeConfig || !canOfferCodeMode(input)) return registry;
  const sandbox = createConfiguredCommandSandbox(runtimeConfig);
  if (!sandbox) return registry;
  const registrations = selectCodeModeRegistrations(registry, input.request.toolPermissionMode);
  if (!registrations.length) return registry;
  const direct = registry.listNormalInvocations!();
  if (!hasRoomForCodeMode(direct)) return registry;
  const module = codeModeModule(input, registrations, sandbox);
  const extra = createConfiguredToolRegistry(undefined, [module], "prepared");
  const name = module.definition.name;
  const invocations = Object.freeze([...direct, ...extra.listNormalInvocations!()]);
  return Object.freeze<ToolRegistry>({
    ...registry,
    discoverOperations: async () => [...await discoverToolOperations(registry), ...await discoverToolOperations(extra)],
    listNormalInvocations: () => invocations,
    listDefinitions: () => [...registry.listDefinitions(), ...extra.listDefinitions()],
    getDefinition: tool => tool === name ? extra.getDefinition(name) : registry.getDefinition(tool),
    getImplementations: () => ({ ...registry.getImplementations(), ...extra.getImplementations() }),
    hasToolsAvailable: () => true,
    execute: (call, options) => call.tool === name ? extra.execute(call, options) : registry.execute(call, options),
  });
}

function codeModeModule(input: CodeModeRequest, registrations: readonly RegisteredToolNormalInvocation[],
  sandbox: PluginCommandSandbox): ToolModuleDeclaration {
  const groups = [...new Set(registrations.flatMap(entry => entry.definition.catalogGroups ?? ["other"]))];
  const contract = CORE_TOOL_CONTRACTS.codeMode;
  const operation = contract.normalInvocation.operations[0]!;
  return {
    definition: {
      name: contract.name, description: operation.summary, catalogGroups: groups,
      executionPolicies: ["execution-agent-v1"], routingCapability: "semantic_lookup",
      controlsRefinement: "mechanical_when_complete",
    },
    normalInvocation: contract.normalInvocation,
    async implementation(params, context) {
      const { request, registry } = input;
      const signal = context?.abortSignal ? AbortSignal.any([request.abortSignal, context.abortSignal]) : request.abortSignal;
      signal.throwIfAborted();
      try {
        if (typeof params.script !== "string") throw new Error("code_mode_invalid_script");
        const scope = context?.executionAuthority?.admittedOperationIds;
        if (!scope?.length) throw new Error("code_mode_scope_unavailable");
        const admitted = new Set(scope);
        const functions = registrations.flatMap(entry => entry.contract.operations.map(op => op.operationId))
          .filter(id => admitted.has(id));
        if (!functions.length) throw new Error("code_mode_scope_unavailable");
        const invoke = createCodeModeBroker({ registrations, admittedOperationIds: functions, registry, request, signal,
          sharedState: context?.sharedState ?? { currentSessionId: request.sessionId } });
        const result = await runCodeModeScript({ script: params.script, sandbox, operations: functions, signal, invoke });
        signal.throwIfAborted();
        return { ok: true, output: JSON.stringify(result), producedNewInformation: true,
          data: { observationMeta: { kind: "task_result", carryPolicy: "never" } } };
      } catch (error) {
        signal.throwIfAborted();
        // Guest stderr and plugin exceptions may include private intermediate results.
        const code = error instanceof Error && /^code_mode_[a-z_]{1,64}$/u.test(error.message)
          ? error.message : "code_mode_execution_failed";
        const message = error instanceof CodeModeApprovalRequired
          ? `The script stopped before ${error.operationId}. Invoke it directly to request approval for the resolved action.` : code;
        return { ok: false, output: message, error: message, errorCode: code, producedNewInformation: false };
      }
    },
  };
}

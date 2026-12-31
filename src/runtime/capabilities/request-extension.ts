import type { ToolDefinition, ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import type { ToolRegistry } from "../ports.js";
import { WORKER_CAPABILITY_COUNT_MAX } from "../orchestration/worker-capabilities/contracts.js";
import { createConfiguredToolRegistry } from "./configured-tool-registry.js";
import { discoverToolOperations } from "./tool-operation-discovery.js";
import type { ToolAvailabilitySource, ToolContextReference } from "./tool-availability.js";

/** A native addition scoped to this request. Discovery remains subject to the effective catalog. */
export type RequestToolExtension = Readonly<{
  module: ToolModuleDeclaration;
  automatic?: true;
  answerReference?: ToolAvailabilitySource["getAnswerReference"];
  controlsReference?: ToolAvailabilitySource["getControlsReference"];
  reference?(selected?: readonly string[]): Promise<ToolContextReference | undefined>;
}>;

// The grant follows the exact parsed native definition, never a name, model field or plugin flag.
const granted = new WeakSet<ToolDefinition>();
export function hasRequestGrant(definition: ToolDefinition): boolean {
  return granted.has(definition);
}

export function extendRequestRegistry(registry: ToolRegistry, module: ToolModuleDeclaration, automatic = false): ToolRegistry {
  const direct = registry.listNormalInvocations?.() ?? [];
  const count = direct.reduce((sum, entry) => sum + entry.contract.operations.length, 0);
  if (count + module.normalInvocation.operations.length > WORKER_CAPABILITY_COUNT_MAX) return registry;
  const name = module.definition.name;
  if (registry.getDefinition(name)) throw new Error("request_tool_identity_conflict");
  const extra = createConfiguredToolRegistry(undefined, [module], "prepared");
  const definition = extra.getDefinition(name)!;
  if (automatic && definition.requiresRequestBinding && !definition.pluginName) granted.add(definition);
  const invocations = Object.freeze([...direct, ...extra.listNormalInvocations!()]);
  return Object.freeze<ToolRegistry>({
    ...registry,
    discoverOperations: async () => [...await discoverToolOperations(registry), ...await discoverToolOperations(extra)],
    listNormalInvocations: () => invocations,
    listDefinitions: () => [...registry.listDefinitions(), ...extra.listDefinitions()],
    getDefinition: tool => tool === name ? extra.getDefinition(name) : registry.getDefinition(tool),
    getAdapter: tool => tool === name ? extra.getAdapter?.(name) : registry.getAdapter?.(tool),
    getImplementations: () => ({ ...registry.getImplementations(), ...extra.getImplementations() }),
    hasToolsAvailable: () => true,
    execute: (call, options) => call.tool === name ? extra.execute(call, options) : registry.execute(call, options),
  });
}

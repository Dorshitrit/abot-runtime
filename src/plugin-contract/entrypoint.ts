export type { ResultContent } from "../capabilities/result-content.js";
import type {
  ResolvedRuntimeToolPath,
  RuntimeToolPathError,
  RuntimeToolPathErrorCode,
  RuntimeToolPathLocation,
  RuntimeToolPathResolver,
  ToolCall,
  ToolCallAdapter,
  ToolCallAdapterInput,
  ToolCatalogGroup,
  PluginToolAvailabilityEntry as ToolAvailabilityEntry,
  ToolDefinition as HostDefinition,
  ToolModuleDeclaration as HostModuleDeclaration,
  ToolModuleRequestPreparation as HostRequestPreparation,
  ToolExecutionContext,
  ToolImplementation,
  ToolImplementationOutput,
} from "../capabilities/tool-types.js";
import type { ToolNormalInvocationContract as HostInvocationContract } from "../capabilities/normal-invocation/contracts.js";
import type { ToolDiscoveryDeclaration as HostDiscoveryDeclaration } from "../capabilities/tool-request-discovery.js";
import type { PluginCommandSandbox } from "./command-sandbox.js";
// Native runtime constraints are outside the plugin authoring contract.
type ToolDefinition = Omit<HostDefinition, "executionEffect">;
type ToolNormalInvocationContract = Readonly<{
  version: HostInvocationContract["version"];
  operations: readonly Omit<HostInvocationContract["operations"][number], "effect">[];
}>;
export type ToolDiscoveryDeclaration = Readonly<{
  definition: Omit<HostDiscoveryDeclaration["definition"], "executionEffect">;
  normalInvocation: ToolNormalInvocationContract;
}>;
export type ToolCapabilityDiscovery = (selected: readonly ToolDiscoveryDeclaration[]) => Promise<readonly string[]>;
type ToolModuleDeclaration = Omit<HostModuleDeclaration,
  "definition" | "normalInvocation" | "prepareRequest" | "discoverCapabilities"> & ToolDiscoveryDeclaration & {
  prepareRequest?: ToolModuleRequestPreparation;
  discoverCapabilities?: ToolCapabilityDiscovery;
};
type ToolModuleRequestPreparation = (
  modules: readonly ToolModuleDeclaration[],
  context?: Parameters<HostRequestPreparation>[1],
) => Promise<readonly ToolModuleDeclaration[]>;
export type { ToolExecutionAuthority, ToolExecutionBinding, ToolExecutionBindingContext } from "../capabilities/tool-execution-binding.js";

export type RuntimePluginLoadContext = {
  id: string;
  path: string;
  stateDir: string;
  rootDir: string;
  runtimeId: string;
  agentBridgeUrl: string;
  runtimePaths: {
    rootDir: string;
    runtimeDir: string;
    agentWorkDir: string;
    sessionsDir: string;
    attachmentsDir: string;
    workspaceDir: string;
    sharedDir: string;
    compiledDir: string;
    traceFile: string;
  };
  runtimePathResolver: RuntimeToolPathResolver;
  commandSandbox?: PluginCommandSandbox;
  config?: Record<string, unknown>;
  secrets?: Readonly<{
    get(name: string): string | undefined;
  }>;
};

export type RuntimePluginEntrypoint = Readonly<{
  handlers: Readonly<Record<string, ToolImplementation>>;
  adapters?: Readonly<Record<string, ToolCallAdapter>>;
  /** Observe availability once before any model sees this request's catalog. */
  prepareRequest?: ToolModuleRequestPreparation;
  /** Metadata-only availability for plugins declaring requiresRequestBinding. */
  discoverCapabilities?: ToolCapabilityDiscovery;
}>;

export type RuntimePluginEntrypointFactory = (
  context: RuntimePluginLoadContext & Readonly<{ pluginRoot: string }>,
) => RuntimePluginEntrypoint;

export type {
  ResolvedRuntimeToolPath,
  RuntimeToolPathError,
  RuntimeToolPathErrorCode,
  RuntimeToolPathLocation,
  RuntimeToolPathResolver,
  ToolAvailabilityEntry,
  ToolCall,
  ToolCallAdapter,
  ToolCallAdapterInput,
  ToolCatalogGroup,
  ToolDefinition,
  ToolExecutionContext,
  ToolImplementation,
  ToolImplementationOutput,
  ToolModuleDeclaration,
  ToolModuleRequestPreparation,
  ToolNormalInvocationContract,
};

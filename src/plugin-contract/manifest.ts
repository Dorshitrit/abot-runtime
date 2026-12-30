import type {
  ToolCatalogGroup,
  ToolControlsRefinement,
  ToolDevelopmentRole,
  ToolEventPresentation,
  ToolNormalInvocationApproval,
  ToolNormalInvocationAttachmentInput,
  ToolNormalInvocationFixedValue,
  ToolNormalInvocationInput,
  ToolNormalInvocationOperation,
  ToolNormalInvocationPayload,
  ToolNormalInvocationOutputChannels,
  ToolOperationResultReference,
  ToolPayloadChannelSpec,
  ToolRoutingCapability,
  ToolRuntimePathBinding,
} from "../capabilities/tool-types.js";
import {
  ABOT_PLUGIN_COMPATIBILITY_EXTENSION,
  type PluginPlatformDeclaration,
} from "./platform-compatibility.js";
import type { RequestExecutionPolicyId } from "../shared/request-execution-policy.js";
export type { ToolOperationResultReference } from "../capabilities/normal-invocation/result-references.js";
export const AGENT_PLUGIN_MANIFEST_SCHEMA =
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export const ABOT_RUNTIME_EXTENSION = "ai.abot.runtime";
export const ABOT_RUNTIME_EXTENSION_VERSION = 1 as const;

export type AgentPluginOperationManifest = Readonly<{
  summary: string;
  /** Opt into a shared request and result contract under the operation's own permissions. */
  protocol?: ToolNormalInvocationOperation["protocol"];
  priority?: number;
  outputChannels?: ToolNormalInvocationOutputChannels;
  /** @deprecated Omit this field. Return identifiers in ordinary tool results and validate them on use. */
  resultReferences?: readonly ToolOperationResultReference[];
  input: ToolNormalInvocationInput;
  selectionControlIds?: readonly string[];
  /** Only these inputs may change on repair. Omit to allow all non-selection inputs. */
  repairControlIds?: readonly string[];
  approval: ToolNormalInvocationApproval;
  fixedParams?: Readonly<Record<string, ToolNormalInvocationFixedValue>>;
  payload?: ToolNormalInvocationPayload;
  attachmentInput?: ToolNormalInvocationAttachmentInput;
}>;

export type AgentPluginCapabilityManifest = Readonly<{
  requiredPermissionMode?: import("../capabilities/tool-permission-mode.js").ToolRequiredPermissionMode;
  description: string;
  /** Optional search metadata for this capability. Up to 16 nonempty terms or phrases of up to 64 characters each. */
  searchKeywords?: readonly string[];
  /** @deprecated Omit for new runtimes. Use catalogGroups for discovery. */
  routingCapability?: ToolRoutingCapability;
  /** @deprecated Omit this field. Declare inputs and guidance through operations and skills. */
  controlsRefinement?: ToolControlsRefinement;
  catalogGroups?: readonly ToolCatalogGroup[];
  skills: readonly string[];
  /** @deprecated Omit this field. Role selection belongs to the model. */
  developmentRoles?: readonly ToolDevelopmentRole[];
  eventPresentation?: ToolEventPresentation;
  payloadChannelSpec?: ToolPayloadChannelSpec;
  runtimePathBindings?: readonly ToolRuntimePathBinding[];
  operations: Readonly<Record<string, AgentPluginOperationManifest>>;
}>;

export type AgentPluginSecretManifest = Readonly<{
  env: string;
  required: boolean;
}>;

export type AgentPluginSettingsManifest = Readonly<{
  defaults: Readonly<Record<string, unknown>>;
}>;

export type AbotRuntimePluginExtension = Readonly<{
  version: typeof ABOT_RUNTIME_EXTENSION_VERSION;
  entrypoint: string;
  /** Supported request routes; omission preserves availability on every route. */
  executionPolicies?: readonly RequestExecutionPolicyId[];
  /** Operations require model-request preparation; unavailable to standalone Tool steps. */
  requiresRequestBinding?: true;
  catalogGroups?: readonly ToolCatalogGroup[];
  settings?: AgentPluginSettingsManifest;
  secrets?: Readonly<Record<string, AgentPluginSecretManifest>>;
  capabilities: Readonly<Record<string, AgentPluginCapabilityManifest>>;
}>;

export type AgentPluginManifest = Readonly<{
  $schema: typeof AGENT_PLUGIN_MANIFEST_SCHEMA;
  name: string;
  version?: string;
  description?: string;
  extensions: Readonly<{
    [ABOT_RUNTIME_EXTENSION]: AbotRuntimePluginExtension;
    [ABOT_PLUGIN_COMPATIBILITY_EXTENSION]?: PluginPlatformDeclaration;
    [namespace: string]: unknown;
  }>;
}>;

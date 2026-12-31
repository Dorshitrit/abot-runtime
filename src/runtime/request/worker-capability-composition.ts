import type { InformationBasketService } from "../information-basket/contracts.js";
import { createInformationBasketCandidateSource, type InformationBasketCandidateSource } from "../information-basket/request-candidates.js";
import { allowsAutomaticPayloadArtifactLoading } from "./execution-payload-artifact-policy.js";
import { preservesFullSuperPayloadTargetContext } from "./super-payload-target-policy.js";
import { bindKnowledgeSkillsToRequest } from "../knowledge-skills/request-store.js";
import type { KnowledgeSkillStore } from "../knowledge-skills/store.js";
import {
  projectAvailableSkills,
  type AvailableSkillsSource,
} from "../knowledge-skills/available-skills.js";
import { randomUUID } from "node:crypto";
import type { RuntimeModelPluginConfig } from "../config/model-plugin-config.js";
import type { RuntimeFilesystemScope } from "../context/runtime-filesystem-scope.js";

import {
  createBundledPluginSkillProvider,
  createConfiguredSkillProvider,
} from "../adapters/configured-skill-provider.js";
import { createRegisteredToolWorkerCapabilityProvider } from "../adapters/registered-tool-worker-capabilities.js";
import type {
  RuntimeConfig,
  SkillProvider,
  ToolRegistry,
} from "../ports.js";
import type { ToolRequestAttachment } from "../../capabilities/tool-types.js";
import type { WorkerCapabilityAdapterProvider, WorkerCapabilityPayloadAuthor } from "../orchestration/worker-capabilities/index.js";
import { extendRequestRegistry, hasRequestGrant, type RequestToolExtension } from "../capabilities/request-extension.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createRequestRuntimeToolRegistry } from "../capabilities/request-runtime-tool-registry.js";
import { routeFilePayloadAuthor } from "./execution-file-payload/author.js";
import {
  projectAvailableTools,
  type ToolAvailabilitySource,
} from "../capabilities/tool-availability.js";
import { createRequestWorkerCapabilityPayloadAuthor } from "./worker-capability-payload.js";
import type { ExecutionPolicyAuthoritySnapshot } from "../orchestration/role-calls/index.js";
import type {
  RequestCapabilityCompositionView,
  RequestCapabilityExecutionView,
} from "./execution-scope.js";

type RequestWorkerCapabilityProviderParams<TRequest> = Readonly<{
  request: TRequest;
  requestWorkingDirectory?: string;
  filesystemScope?: RuntimeFilesystemScope;
  executionPolicyAuthority?: ExecutionPolicyAuthoritySnapshot;
  modelPlugins?: RuntimeModelPluginConfig;
  requestAttachments?: readonly ToolRequestAttachment[];
  runtimeConfig?: RuntimeConfig;
  toolRegistryOverride?: ToolRegistry;
  extensions?: readonly RequestToolExtension[];
  knowledgeSkillStore?: KnowledgeSkillStore;
  informationBasket?: InformationBasketService;
}>;

/**
 * Creates one lazy, request-scoped Worker capability source from declarative
 * role config and the neutral runtime Tool Registry.
 */
export function createRequestWorkerCapabilityProvider(
  params: RequestWorkerCapabilityProviderParams<RequestCapabilityCompositionView>,
): WorkerCapabilityAdapterProvider<RequestCapabilityExecutionView> &
  ToolAvailabilitySource & AvailableSkillsSource & InformationBasketCandidateSource {
  let requestToolRegistry: ToolRegistry | undefined;
  let requestSkillProvider: SkillProvider | undefined;

  function getRequestToolRegistry(): ToolRegistry {
    if (requestToolRegistry) return requestToolRegistry;
    let toolRegistryOverride = params.toolRegistryOverride;
    for (const extension of params.extensions ?? []) {
      toolRegistryOverride = extendRequestRegistry(
        toolRegistryOverride ?? createConfiguredToolRegistry(params.runtimeConfig, []),
        extension.module, extension.automatic,
      );
    }
    const registryInput = {
      request: params.request,
      requestWorkingDirectory: params.requestWorkingDirectory,
      toolPermissionMode: params.request.toolPermissionMode,
      executionPolicy: params.executionPolicyAuthority?.id,
      ...(params.modelPlugins ? { modelPlugins: params.modelPlugins } : {}),
      ...(params.requestAttachments
        ? { requestAttachments: params.requestAttachments }
        : {}),
      ...(params.runtimeConfig ? { runtimeConfig: params.runtimeConfig } : {}),
      ...(toolRegistryOverride ? { toolRegistryOverride } : {}),
    };
    requestToolRegistry ??= createRequestRuntimeToolRegistry(registryInput);
    return requestToolRegistry;
  }

  function getRequestSkillProvider(): SkillProvider {
    if (!requestSkillProvider) {
      const listToolDefinitions = () =>
        getRequestToolRegistry().listDefinitions();
      requestSkillProvider = params.runtimeConfig
        ? createConfiguredSkillProvider({
            config: params.runtimeConfig,
            listToolDefinitions,
          })
        : createBundledPluginSkillProvider({ listToolDefinitions });
    }
    return requestSkillProvider;
  }

  const provider =
    createRegisteredToolWorkerCapabilityProvider<RequestCapabilityExecutionView>(
      {
        getRequestToolRegistry,
        allowRelatedArtifactLoading: allowsAutomaticPayloadArtifactLoading(
          params.executionPolicyAuthority,
        ),
        preserveFullBoundedTargetContext: preservesFullSuperPayloadTargetContext(
          params.executionPolicyAuthority,
        ),
        requestId: params.request.requestId,
        ...(params.request.toolResources
          ? { toolResources: params.request.toolResources }
          : {}),
        sessionId: params.request.sessionId,
        requestContext: Object.freeze({
          agentMode: params.request.agentMode,
          toolPermissionMode: params.request.toolPermissionMode,
          ...(params.request.modelPreference
            ? { modelPreference: params.request.modelPreference }
            : {}),
        }),
        abortSignal: params.request.abortSignal,
        toolPermissionMode: params.request.toolPermissionMode,
        ...(params.request.toolApprovalController
          ? {
              toolApprovalController: params.request.toolApprovalController,
            }
          : {}),
        payloadAuthor: selectPayloadAuthor(),
        loadActionSkillContext: (toolName) =>
          getRequestSkillProvider().getActionContext(toolName),
        nextApprovalId: () => `approval:${randomUUID()}`,
        onEvent: params.request.onEvent,
        ...(params.request.effectPersistence
          ? { effectPersistence: params.request.effectPersistence }
          : {}),
      },
    );

  function selectPayloadAuthor(): WorkerCapabilityPayloadAuthor {
    const legacy = createRequestWorkerCapabilityPayloadAuthor(
      params.request,
      params.executionPolicyAuthority?.capabilityAuthorities,
      params.filesystemScope,
      params.executionPolicyAuthority,
    );
    if (params.executionPolicyAuthority?.rootContractId !== "execution_agent") return legacy;
    return routeFilePayloadAuthor(params.request, legacy, params.executionPolicyAuthority);
  }
  const getAvailableTools: ToolAvailabilitySource["getAvailableTools"] = purpose =>
    projectAvailableTools(getRequestToolRegistry().listNormalInvocations?.(), purpose);
  const candidates = createInformationBasketCandidateSource({
    request: params.request, service: params.informationBasket, getAvailableTools: () => getAvailableTools() ?? [],
  });
  const extension = params.extensions?.find(item => item.reference);
  const referenceFor = extension?.reference;
  const controlsOwner = params.extensions?.find(item => item.controlsReference);
  const extensionIds = extension?.module.normalInvocation.operations.map(item => item.operationId) ?? [];
  return Object.freeze({
    ...provider,
    ...candidates,
    getAvailableTools,
    ...(extension?.answerReference ? {
      getAnswerReference: async () => {
        const definition = getRequestToolRegistry().getDefinition(extension.module.definition.name);
        if (!definition || !hasRequestGrant(definition)) return;
        return extension.answerReference?.();
      },
    } : {}),
    ...(controlsOwner ? {
      getControlsReference: async (capabilityId: string, selection: Readonly<Record<string, unknown>>) => {
        const { module, controlsReference } = controlsOwner;
        if (!module.normalInvocation.operations.some(item => item.operationId === capabilityId)) return;
        const definition = getRequestToolRegistry().getDefinition(module.definition.name);
        if (!definition || !hasRequestGrant(definition)) return;
        return controlsReference?.(capabilityId, selection);
      },
    } : {}),
    ...(extension && referenceFor ? {
      getDecisionReference: async (selected?: readonly string[]) => {
        if (!getRequestToolRegistry().getDefinition(extension.module.definition.name)) return;
        const reference = await referenceFor(selected);
        // The registry is request-scoped, but a grant can end between discovery and use.
        return reference ?? (selected ? { unavailableOperationIds: extensionIds } : undefined);
      },
    } : {}),
    getAvailableSkills: () => projectAvailableSkills(
      params.knowledgeSkillStore
        ? bindKnowledgeSkillsToRequest(params.knowledgeSkillStore, params.executionPolicyAuthority?.rootContractId)
        : undefined,
      getAvailableTools(),
    ),
  });
}

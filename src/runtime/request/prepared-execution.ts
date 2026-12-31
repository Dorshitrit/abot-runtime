import { projectRolePresentationEvent } from "../events/role-presentation.js";
import { hasExecutionHistoryAuthority } from "../context/execution-history-policy.js";
import { captureRequestReasoningPreference } from "./reasoning-preference.js";
import { projectRequestModelSelection } from "./model-selection-presentation.js";
import { bindRequestWorkingDirectory } from "../capabilities/request-working-directory.js";
import { prepareChatAttachments } from "../capabilities/chat-attachments/request.js";
import { prepareSessionHistory } from "../capabilities/session-history/request.js";
import { createSessionReplyReferences } from "../capabilities/session-history/inline-references.js";
import { prepareAgentTables } from "../capabilities/agent-tables/request.js";
import { projectExecutionExcerptBudget, resolveExecutionExcerptBudget } from "../steps/execution-agent/capability-result-budget.js";
import { resolveModelContextBudget } from "../model/model-context-budget.js";
import { MODEL_STEPS } from "../../shared/model-steps.js";
import { prepareSandboxCommandPaths } from "./sandbox-command-paths.js";
import { createSandboxFileWriteReader } from "../command-sandbox/review/file-writes.js";
import { hasSuperContextContract } from "../context/super-context-policy.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { isSparkSession } from "../../sessions/spark-session.js";
import type { AgentMode } from "../../shared/types.js";
import {
  createSuperFailureFinalization,
  type SuperFailureFinalization,
} from "./super-failure-explanation.js";
import type WebSocket from "ws";
import type { SessionRequestLifecycleSnapshot } from "../../sessions/request-lifecycle/contracts.js";
import type { ToolRequestAttachment } from "../../capabilities/tool-types.js";
import type { EventSink } from "../ports.js";
import type {
  RequestHandlerOptions,
  RequestExecutionSeed,
} from "./contracts.js";
import type { parseRequestInput } from "./input.js";
import type { resolveRequestDependencies } from "./dependencies.js";
import type { RequestToolResources } from "../capabilities/request-tool-resources.js";
import type { RequestLifecycle } from "../orchestration/lifecycle/request-lifecycle.js";
import type { RequestSteeringInbox } from "./request-steering.js";
import { projectRequestClock, type RequestTemporalContext } from "../context/request-temporal-context.js";
import { resolveSessionWorkingDirectory } from "../projects/session-paths.js";
import { captureTurnStartCheckpoint } from "../project-checkpoints/turn-start.js";
import { bindProjectFileMutationBackup } from "../project-checkpoints/request-mutation-backup.js";
import { resolveModelSelection } from "../model/model-selection.js";
import { resolveScheduledExecution } from "./scheduled-execution.js";
import { resolveRequestExecutionPolicy } from "./role-executor-composition.js";
import {
  initializeRequestSession,
  openRequestSession,
} from "../session/request-session.js";
import { snapshotRequestHistory } from "../session/request-history.js";
import {
  createRequestSessionTitleUpdater,
  shouldGenerateSessionTitle,
} from "../session/session-title.js";
import {
  createPersistentRequestEvents,
  createRequestCallbacks,
} from "../streaming/request-callbacks.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/index.js";
import { restoreApprovalCompaction } from "./approval-wait/super-compaction-restore.js";
import { createRequestSessionMemory } from "../context/session-memory/index.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { resolvePolicySessionMemoryCompactor } from "../context/super-compaction/history-routing.js";
import { restoreRequestSessionMemory } from "../context/session-memory/snapshot.js";
import { snapshotSessionArtifactPathTargets } from "./session-artifact-path-persistence.js";
import {
  createRequestExecutionScope,
  type CompiledRequestExecutionPolicy,
} from "./execution-scope.js";
import { createRequestWorkerCapabilityProvider } from "./worker-capability-composition.js";
import { withToolApprovalWait } from "./tool-approval-wait.js";
import { RequestActivationEvents } from "./approval-wait/activation-events.js";
import { createRequestApprovalGate } from "./approval-wait/approval-gate.js";

export type RequestPreparationInput = Readonly<{
  ws: WebSocket;
  options: RequestHandlerOptions;
  input: ReturnType<typeof parseRequestInput>;
  dependencies: ReturnType<typeof resolveRequestDependencies>;
  resources: RequestToolResources;
  lifecycle: RequestLifecycle;
  steering: RequestSteeringInbox;
  temporalContext: RequestTemporalContext;
  initialEvents: EventSink;
  onFailurePolicyReady?(policy: CompiledRequestExecutionPolicy): void;
  onSessionAdmitted?(agentMode: AgentMode): void;
  onFailureFinalizationReady?(finalization: SuperFailureFinalization): void;
  onEventsReady(
    events: EventSink,
    callbacks: ReturnType<typeof createRequestCallbacks>,
    durable: RequestActivationEvents | undefined,
  ): void;
}>;

export async function prepareRequestExecution(params: RequestPreparationInput) {
  const { options, input, dependencies, resources, lifecycle, steering } =
    params;
  const { requestId, sessionId } = input;
  const { sessionStore, modelGatewayClient, longTermMemory, eventSinkFactory } =
    dependencies;
  const resume = options.approvalExecution?.resume;
  const schedule = resolveScheduledExecution(options, input);
  const loaded = dependencies.loadDecisionEnvironment();
  const selection = resolveModelSelection({
    agentMode: input.rawAgentMode,
    modelPreference: input.rawModelPreference,
    modelPolicy: loaded.modelPolicy,
    ...(loaded.modelExecutionPolicies
      ? { modelExecutionPolicies: loaded.modelExecutionPolicies }
      : {}),
  });
  const reasoningPreference = captureRequestReasoningPreference(input.rawReasoningPreference, selection);
  const executionPolicy = resolveRequestExecutionPolicy(
    resume?.snapshot.seed.executionPolicySelection?.policy ??
      selection.execution.policy,
  );
  params.onFailurePolicyReady?.(executionPolicy);
  const opened = resume
    ? undefined
    : await openRequestSession({
        sessionId,
        requestId,
        rawAttachments: input.rawAttachments,
        sessionCreation: input.sessionCreation,
        sessionStore,
        attachmentStore: dependencies.attachmentStore,
        activation: options.approvalExecution?.activation,
      });
  const durable = createExecutionEvents(params, opened?.activation);
  const events =
    durable?.events ??
    createPersistentRequestEvents({
      currentEvents: params.initialEvents,
      eventSinkFactory,
      requestId,
      sessionId,
      sessionStore,
      ws: params.ws,
    });
  if (durable) params.initialEvents.dispose();
  const callbacks = createRequestCallbacks(
    events,
    requestId,
    resume?.snapshot.presentation,
  );
  params.onEventsReady(events, callbacks, durable);
  const generateSessionTitle =
    resume?.snapshot.seed.shouldGenerateSessionTitle ??
    shouldGenerateSessionTitle(opened!.session);
  const historyMessages =
    resume?.snapshot.seed.historyMessages ??
    snapshotRequestHistory(opened!.session);
  const sessionMemoryCompactor = resolvePolicySessionMemoryCompactor(
    dependencies.sessionMemoryCompactor,
    dependencies.superSessionMemoryCompactor,
    executionPolicy.authority,
  );
  let sessionMemory;
  if (resume?.snapshot.sessionMemory) {
    sessionMemory = restoreRequestSessionMemory(resume.snapshot.sessionMemory, {
      sessionId,
      repository: sessionStore,
      compactor: sessionMemoryCompactor,
    });
  } else if (!resume) {
    sessionMemory = createRequestSessionMemory({
      sessionId,
      session: opened!.session,
      ...(hasExecutionHistoryAuthority(executionPolicy.authority)
        ? { scope: "execution_agent" as const } : {}),
      repository: sessionStore,
      compactor: sessionMemoryCompactor,
    });
  }
  const initialized = resume
    ? undefined
    : await initializeRequestSession({
        opened: opened!,
        sessionId,
        requestId,
        prompt: input.prompt,
        agentMode: selection.agentMode,
        sessionStore,
        attachmentStore: dependencies.attachmentStore,
        events,
        onUserMessagePersisted: () =>
          params.onSessionAdmitted?.(selection.agentMode),
        ...(schedule ? { schedule } : {}),
      });
  await captureTurnStartCheckpoint({
    project: opened?.session.project, config: options.runtimeConfig,
    sessionId, requestId, sessionStore, signal: lifecycle.signal, events,
  });
  const requestWorkingDirectory =
    resume?.snapshot.requestWorkingDirectory ??
    resolveSessionWorkingDirectory(opened!.session) ??
    options.runtimeConfig?.paths.agentWorkDir ??
    process.cwd();
  const toolAttachments: readonly ToolRequestAttachment[] = resume?.snapshot
    .toolAttachments ?? [
    ...initialized!.toolAttachments,
    ...(options.automationInputAttachments ?? []),
  ];
  if (resume) resources.restore(resume.snapshot.resources);
  let controller = dependencies.toolApprovalController;
  if (controller && !options.approvalExecution) {
    controller = withToolApprovalWait(controller, lifecycle);
  }
  const modelAttachments =
    resume?.snapshot.seed.attachments ?? initialized?.modelAttachments;
  const memoryRecallLimit =
    options.runtimeConfig?.longTermMemory?.maxRecallCallsPerRequest;
  const baseSeed = resume?.snapshot.seed ?? {
    requestId,
    sessionId,
    prompt: initialized!.prompt,
    temporalContext: params.temporalContext,
    ...(isSparkSession(opened!.session)
      ? { sessionKind: "spark" as const }
      : {}),
    historyMessages,
    shouldGenerateSessionTitle: generateSessionTitle,
    runnerConfig: loaded.runnerConfig,
    executionPolicySelection: selection.execution,
    ...(modelAttachments?.length ? { attachments: modelAttachments } : {}),
    agentMode: selection.agentMode,
    ...(reasoningPreference ? { reasoningPreference } : {}),
    ...(selection.modelPreference
      ? { modelPreference: selection.modelPreference }
      : {}),
    ...(selection.modelPolicy ? { modelPolicy: selection.modelPolicy } : {}),
    toolPermissionMode: input.toolPermissionMode,
    ...(options.effectPersistence
      ? { effectPersistence: options.effectPersistence }
      : {}),
    ...(options.automationOutputContract
      ? { automationOutputContract: options.automationOutputContract }
      : {}),
    sessionArtifactPaths: snapshotSessionArtifactPathTargets(
      opened!.session.artifactPaths,
    ),
    ...(memoryRecallLimit !== undefined ? { memoryRecallLimit } : {}),
  };
  if (!resume) events.event("request.model.selected", {
    sessionId, ...projectRequestModelSelection(baseSeed, executionPolicy.rootContract, Date.now()),
  });
  const compactionConfiguration = projectSuperCompactionConfiguration(
    baseSeed,
    executionPolicy.authority,
  );
  const preparedSeed: RequestExecutionSeed = {
    ...baseSeed,
    ...compactionConfiguration,
    ...(schedule ? { scheduledExecution: schedule } : {}),
    toolResources: resources,
    modelGatewayClient,
    longTermMemory,
    requestSteering: steering,
    sessionMemory,
    contextCompactionStore: createRequestContextCompactionStore(),
    ...(controller ? { toolApprovalController: controller } : {}),
    ...(options.approvalExecution
      ? {
          modelInvocationScope:
            options.approvalExecution.activation.activationId,
          approvalGate: createRequestApprovalGate({
            resources,
            controller,
            signal: lifecycle.signal,
            onEvent: (name, payload) => {
              events.event(name, payload);
            },
          }),
        }
      : {}),
    abortSignal: lifecycle.signal,
    userInteractions: callbacks.userInteractions,
    onAcknowledgement: callbacks.onAcknowledgement,
    onSessionTitle: createRequestSessionTitleUpdater({
      shouldGenerateTitle: generateSessionTitle,
      sessionId,
      requestId,
      sessionStore,
      events,
      abortSignal: lifecycle.signal,
    }),
    onThinkingDelta: callbacks.onThinkingDelta,
    onThinkingTrace: callbacks.onThinkingTrace,
    onAnswerToken: callbacks.onAnswerToken,
    onEvent: (name, extra) => {
      events.event(name, projectRolePresentationEvent(executionPolicy.rootContract.contractId, name, extra));
    },
  };
  const superFailureFinalization = createSuperFailureFinalization({
    request: preparedSeed,
    executionPolicy,
    readBudgets: () => lifecycle.snapshotBudgets(),
  });
  if (superFailureFinalization)
    params.onFailureFinalizationReady?.(superFailureFinalization);
  const seed: RequestExecutionSeed = resume
    ? {
        ...preparedSeed,
        contextCompactionStore: restoreApprovalCompaction({
          snapshot: resume.snapshot.compaction,
          ledgerCheckpoint: resume.snapshot.runner.ledger,
          requestId,
          prompt: baseSeed.prompt,
          executionPolicy,
        }),
      }
    : preparedSeed;
  const runtimePathResolver = options.toolRegistry?.prepareRequest ? createRuntimeToolPathResolver(
    bindRequestWorkingDirectory(options.toolRegistry.prepareSharedState?.() ?? {}, requestWorkingDirectory).runtimePaths,
  ) : undefined;
  const commandPaths = runtimePathResolver ? await prepareSandboxCommandPaths({
    config: options.runtimeConfig, sessionId, requestId, opened: opened?.session, store: sessionStore,
    workingDirectory: requestWorkingDirectory,
    onDispose: resources.onRequestDispose, resume: resume?.snapshot,
  }) : undefined;
  if (commandPaths?.project && options.runtimeConfig && hasSuperContextContract(executionPolicy.authority, "delegated.worker")) {
    resources.readFileWrites = createSandboxFileWriteReader(options.runtimeConfig.paths.runtimeDir, sessionId, requestId);
  }
  const toolRegistry = options.toolRegistry?.prepareRequest
    ? await options.toolRegistry.prepareRequest({
        requestId,
        rootContractId: executionPolicy.rootContract.contractId,
        executionPolicy: executionPolicy.authority.id,
        runtimePathResolver,
        backupBeforeFileMutation: bindProjectFileMutationBackup({
          project: opened?.session.project, resuming: Boolean(resume), workingDirectory: requestWorkingDirectory,
          config: options.runtimeConfig, sessionId, requestId, store: sessionStore, signal: lifecycle.signal,
        }),
        ...(commandPaths ? {sandboxPathResolver: commandPaths.resolver} : {}),
        requestState: resources.state,
        onRequestDispose: resources.onRequestDispose,
      })
    : options.toolRegistry;
  const binding = {
    config: options.runtimeConfig, seed, authority: executionPolicy.authority, state: resources.state,
    currentProfile: resume && seed.executionPolicySelection?.primaryProfileId
      ? loaded.modelExecutionPolicies?.[seed.executionPolicySelection.primaryProfileId] : undefined,
    resumed: !!resume, automation: !!opened?.session.automationOrigin,
  };
  let replyReferences: ReturnType<typeof createSessionReplyReferences> | undefined;
  const history = await prepareSessionHistory({
    ...binding, source: options.sessionStore?.sessionHistory,
    registerCitationResolver(resolve, available) {
      replyReferences = createSessionReplyReferences(resolve, available);
    },
  });
  const documents = await prepareChatAttachments({
    ...binding, sessions: sessionStore, persisted: initialized?.persisted, store: dependencies.attachmentStore,
  });
  const extension = await prepareAgentTables({
    ...binding,
    resultBudget: () => executionPolicy.authority.rootContractId === "execution_agent"
      ? resolveExecutionExcerptBudget(seed)
      : projectExecutionExcerptBudget(resolveModelContextBudget({
          runnerConfig: seed.runnerConfig, agentMode: seed.agentMode, modelStep: MODEL_STEPS.WORKER_DECISION,
          modelPreference: seed.modelPreference, modelPolicy: seed.modelPolicy, reasoningPreference: seed.reasoningPreference,
        })),
  });
  lifecycle.signal.throwIfAborted();
  resources.assertRestoredStateClaimed();
  const request = createRequestExecutionScope({
    seed: {
      ...seed,
      temporalContext: projectRequestClock(seed.temporalContext ?? params.temporalContext, extension?.timeZone, resources.state),
      ...(documents?.context && { attachmentContext: documents.context }),
    },
    responseGuidance: replyReferences?.guidance,
    ...(options.informationBasket ? { informationBasket: options.informationBasket } : {}),
    ...(options.knowledgeSkillStore ? { knowledgeSkillStore: options.knowledgeSkillStore } : {}),
    requestWorkingDirectory,
    // Only a bound project or agent folder is shared with the isolated command environment.
    relativeModelPaths: commandPaths?.project !== undefined,
    executionPolicy,
    ...(superFailureFinalization ? { superFailureFinalization } : {}),
    createWorkerCapabilities: (view, filesystemScope) =>
      createRequestWorkerCapabilityProvider({
        request: view,
        extensions: [
          ...(extension ? [extension] : []), ...(history ? [{ module: history }] : []),
          ...(documents?.module ? [{ module: documents.module }] : []),
        ],
        requestWorkingDirectory,
        ...(filesystemScope ? { filesystemScope } : {}),
        executionPolicyAuthority: executionPolicy.authority,
        ...(seed.executionPolicySelection?.plugins
          ? { modelPlugins: seed.executionPolicySelection.plugins }
          : {}),
        requestAttachments: toolAttachments,
        ...(options.runtimeConfig
          ? { runtimeConfig: options.runtimeConfig }
          : {}),
        ...(toolRegistry ? { toolRegistryOverride: toolRegistry } : {}),
        knowledgeSkillStore: options.knowledgeSkillStore,
        informationBasket: options.informationBasket,
      }),
  });
  return {
    request,
    seed,
    projectReplyReferences: replyReferences?.project,
    events,
    callbacks,
    durable,
    ...(commandPaths?.project ? {sandboxProject: commandPaths.project} : {}),
    requestWorkingDirectory,
    toolAttachments,
  };
}

function createExecutionEvents(
  params: RequestPreparationInput,
  openedActivation: SessionRequestLifecycleSnapshot | undefined,
): RequestActivationEvents | undefined {
  const options = params.options.approvalExecution;
  if (!options) return undefined;
  const store = params.dependencies.sessionStore.requestLifecycle;
  if (!store) throw new Error("durable_approval_store_unavailable");
  const current = options.resume?.current ?? openedActivation;
  if (!current) throw new Error("request_activation_missing");
  return new RequestActivationEvents(
    store,
    current,
    params.dependencies.eventSinkFactory,
    params.ws,
  );
}

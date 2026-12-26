import type { createRuntimeWebClient } from "../services/runtime-web-client.js";
type ReasoningConfigClient = ReturnType<typeof createRuntimeWebClient>;

export type AgentMode = "auto" | "fast" | "reasoning" | "deep";
import type { ToolPermissionMode } from "../lib/tool-permission-mode.js";
export type { ToolPermissionMode } from "../lib/tool-permission-mode.js";

export declare function normalizeAgentMode(mode: unknown): AgentMode;
export declare function normalizeToolPermissionMode(
  value: unknown,
): ToolPermissionMode;

export interface RuntimeSelectionOptionSurface {
  readonly value: string;
  readonly textContent: string | null;
}

export interface RuntimeSelectionOptionCollection extends Iterable<RuntimeSelectionOptionSurface> {
  readonly length: number;
  readonly [index: number]: RuntimeSelectionOptionSurface | undefined;
}

export interface RuntimeSelectionEnvironmentSelectSurface {
  value: string;
  innerHTML: string;
  readonly options: RuntimeSelectionOptionCollection;
  append(option: unknown): unknown;
}

export interface RuntimeSelectionModelSelectSurface {
  value: string;
  innerHTML: string;
  disabled: boolean;
  readonly options: RuntimeSelectionOptionCollection;
  appendChild(option: unknown): unknown;
}

export interface RuntimeSelectionClassListSurface {
  toggle(token: string, force?: boolean): unknown;
}

export interface RuntimeSelectionPickerButtonSurface {
  hidden: boolean;
  innerHTML: string;
  title: string;
  readonly classList: RuntimeSelectionClassListSurface;
  setAttribute(name: string, value: string): void;
}

export interface RuntimeSelectionControlButtonSurface {
  innerHTML: string;
  title: string;
  disabled: boolean;
  readonly classList: RuntimeSelectionClassListSurface;
  setAttribute(name: string, value: string): void;
  focus(): void;
}

export interface RuntimeSelectionAgentModeButtonSurface {
  innerHTML: string;
  disabled: boolean;
  readonly classList: RuntimeSelectionClassListSurface;
  setAttribute(name: string, value: string): void;
  focus(): void;
}

export interface RuntimeSelectionPickerMenuSurface {
  hidden: boolean;
  innerHTML: string;
  readonly classList: RuntimeSelectionClassListSurface;
}

export interface RuntimeSelectionControlMenuSurface extends RuntimeSelectionPickerMenuSurface {
  setAttribute(name: string, value: string): void;
  querySelectorAll(selector: string): Iterable<Element>;
}

export interface RuntimeSelectionControllerDependencies {
  readonly state: {
    config: Readonly<{
      environments?: readonly Readonly<{
        id?: unknown;
        label?: unknown;
      }>[];
      defaultEnvironmentId?: unknown;
      backend?: unknown;
      supportedToolPermissionModes?: readonly unknown[];
    }> | null;
    pinnedSessionIds: readonly string[];
    sessionModes: Record<string, Record<string, unknown>>;
    sessionModels: Record<string, unknown>;
    lastModelByEnvironment: Record<string, unknown>;
    agentMode: AgentMode;
    supportedAgentModes: AgentMode[];
    agentModeMenuOpen: boolean;
    reasoningBudgetMenuOpen?: boolean;
    permissionModeMenuOpen: boolean;
    agentPickerOpen: boolean;
    modelProfiles: Array<
      Record<string, unknown> & {
        id: string;
        label?: string;
        provider?: string;
        supportsImageInput?: boolean;
        capabilities?: Readonly<{
          inputModalities?: readonly unknown[];
        }>;
      }
    >;
    defaultModelProfileId: string;
    currentSessionId: string;
    sessionViewVersion?: number;
    requestLifecycles?: Map<string, { generation?: string }>;
  };
  readonly dom: Readonly<{
    environmentSelect: RuntimeSelectionEnvironmentSelectSurface;
    modelSelect: RuntimeSelectionModelSelectSurface;
    modelSelectButton?: HTMLButtonElement;
    agentPickerButton: RuntimeSelectionPickerButtonSurface;
    agentPickerMenu: RuntimeSelectionPickerMenuSurface;
    permissionModeButton: RuntimeSelectionControlButtonSurface;
    permissionModeMenu: RuntimeSelectionControlMenuSurface;
    agentModeButton: RuntimeSelectionAgentModeButtonSurface;
    agentModeMenu: RuntimeSelectionControlMenuSurface;
    reasoningBudgetControl?: HTMLElement;
    reasoningBudgetButton?: HTMLButtonElement;
    reasoningBudgetMenu?: HTMLElement;
  }>;
  readonly preferences: Readonly<Partial<import("../services/conversation-reasoning-preferences.js").ConversationReasoningPreferences> & {
    loadPinnedSessions(): string[];
    loadLastToolPermissionMode(normalize: (value: unknown) => ToolPermissionMode): ToolPermissionMode;
    saveLastToolPermissionMode(mode: ToolPermissionMode): void;
    loadModelPreferences(): {
      sessionModels: Record<string, unknown>;
      lastModelByEnvironment: Record<string, unknown>;
    };
    saveModelPreferences(
      sessionModels: Record<string, unknown>,
      lastModelByEnvironment: Record<string, unknown>,
    ): void;
  }>;
  readonly modelSelector: Readonly<{
    sync(): void;
  }>;
  readonly client: Readonly<{
    loadConfigDashboard?: ReasoningConfigClient["loadConfigDashboard"];
    saveConfigFile?: ReasoningConfigClient["saveConfigFile"];
    applyRuntimeConfiguration?: ReasoningConfigClient["applyRuntimeConfiguration"];
    getSessionPermission?(sessionId: string, environmentId: string): Promise<Record<string, unknown>>;
    setSessionPermission?(sessionId: string, mode: string, environmentId: string): Promise<Record<string, unknown>>;
    getAgentMode(environmentId: string): Promise<Record<string, unknown>>;
    setAgentMode(
      mode: AgentMode,
      environmentId: string,
    ): Promise<Record<string, unknown>>;
    listModels(environmentId: string): Promise<Record<string, unknown>>;
  }>;
  readonly recordControlEvent: (event: {
    type: "control";
    name: string;
    tone: "failed";
    summary: string;
  }) => void;
  readonly onAttachmentPolicyChange: () => void;
  readonly getComposerSessionId?: () => string;
  readonly getComposerIsHome?: () => boolean;
  readonly hasUnsentDraft?: (scope: { environmentId: string; sessionId: string }) => boolean;
  readonly getSubmissionScopes?: () => Iterable<{ environmentId: string; sessionId: string }>;
  readonly onModelCatalogLoading?: () => void;
  readonly onModelCatalogLoaded?: (payload: Record<string, unknown>) => void;
  readonly onModelCatalogUnavailable?: (error: unknown) => void;
  readonly onReasoningConfigurationApplied?: () => Promise<boolean>;
}

export declare function createRuntimeSelectionController(
  options: RuntimeSelectionControllerDependencies,
): {
  applyModelSelection(): void;
  capturePermissionRead(sessionId: string, environmentId: string): () => boolean;
  applySessionSnapshot(payload: Record<string, unknown>, scope: { environmentId: string; sessionId: string; viewVersion?: number; stalePermission?: boolean }): boolean;
  observeRunEvent(message: Record<string, unknown>): boolean;
  clearRunSelection(): void;
  pruneEmptyDraftSelections(scope?: { environmentId: string; sessionId: string }): boolean;
  retireSessionSelection(scope: { environmentId: string; sessionId: string }): boolean;
  selectedAgentMode(): AgentMode;
  modelProfileIdForSession(sessionId: string): string;
  clearSessionMode(sessionId: string): void;
  configuredEnvironmentOptions(): Array<{ value: string; label: string }>;
  currentToolPermissionMode(): ToolPermissionMode;
  environmentOptions(): Array<{ value: string; label: string }>;
  loadAgentMode(): Promise<boolean>;
  loadModels(): Promise<boolean>;
  loadPreferences(): void;
  rememberModelSelection(options?: { explicit?: boolean }): void;
  renderAgentMode(): void;
  renderAgentPicker(): void;
  renderEnvironmentOptions(): void;
  renderModels(): void;
  renderPermissionMode(): void;
  saveModelPreferences(): void;
  selectedEnvironmentId(): string;
  selectedReasoningPreference(): import("../../../shared/model-reasoning.js").ModelReasoningPreference | undefined;
  selectedModelPreference(): Record<string, unknown> | null;
  selectedModelSupportsImageInput(profileId?: string): boolean;
  setAgentMode(mode: AgentMode): Promise<boolean>;
  setToolPermissionMode(mode: ToolPermissionMode): void | Promise<void>;
  permissionSettings(): { toolPermissionMode: ToolPermissionMode; initializeSessionPermission?: boolean };
  refreshSessionPermission(message?: Record<string, unknown>): Promise<void>;
  submittedSessionPermission(attempt: { action: string; payload: { scope: { sessionId: string; environmentId: string } }; settings: { initializeSessionPermission?: boolean; toolPermissionMode: string } }): void;
  initializeSessionMode(sessionId: string): void;
};

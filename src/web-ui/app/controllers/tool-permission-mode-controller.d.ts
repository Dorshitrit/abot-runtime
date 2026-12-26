import type {
  RuntimeSelectionControllerDependencies,
  createRuntimeSelectionController,
} from "./runtime-selection-controller.js";

type SelectionDependencies = RuntimeSelectionControllerDependencies;

export declare function createToolPermissionModeController(options: {
  state: Pick<SelectionDependencies["state"],
    "config" | "sessionModes" | "permissionModeMenuOpen"> & Partial<Pick<SelectionDependencies["state"], "currentSessionId" | "sessionViewVersion">>;
  dom: Pick<SelectionDependencies["dom"],
    "permissionModeButton" | "permissionModeMenu">;
  preferences: Pick<SelectionDependencies["preferences"],
    "loadLastToolPermissionMode" | "saveLastToolPermissionMode">;
  recordControlEvent: SelectionDependencies["recordControlEvent"];
  client?: Pick<SelectionDependencies["client"], "getSessionPermission" | "setSessionPermission">;
  selectedEnvironmentId?: () => string;
  getComposerSessionId: () => string;
}): Pick<ReturnType<typeof createRuntimeSelectionController>,
  "capturePermissionRead" | "clearSessionMode" | "currentToolPermissionMode" | "initializeSessionMode" |
  "renderPermissionMode" | "setToolPermissionMode" | "permissionSettings" | "refreshSessionPermission" | "submittedSessionPermission"
> & {
  applySessionPermission(payload: Record<string, unknown>, scope: { environmentId: string; sessionId: string; viewVersion?: number; stalePermission?: boolean }): void;
};

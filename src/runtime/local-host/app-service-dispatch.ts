import type { InformationBasketService } from "../information-basket/contracts.js";
import type { PersonalSkillManagementService } from "../knowledge-skills/personal-contracts.js";
import type { BuiltinSkillManagementService } from "../knowledge-skills/builtin-management.js";
import type { RuntimeEnvironmentServices } from "../composition.js";
import type { RuntimeAttachmentStore } from "../attachments/store.js";
import type { SessionStore } from "../ports.js";
import type { RuntimeProjectService } from "../projects/contracts.js";
import type { SchedulerService } from "../scheduler/contracts.js";
import { listOrdinarySessionPage } from "./ordinary-session-page.js";
import type { AutomationService } from "../automations/service.js";

export const LOCAL_SESSION_METHODS = [
  "getOrCreateSession",
  "createAssistantConversation",
  "getAllSessions",
  "listSessions",
  "listOrdinary",
  "getSessionById",
  "getSessionSnapshot",
  "getRequestReplayById",
  "updateSessionTitle",
  "setSessionToolPermissionMode",
  "updateSessionRuntimeMode",
  "appendMessage",
  "appendContextEntry",
  "upsertArtifactPaths",
  "startRequestStream",
  "appendRequestEvent",
  "deleteSession",
  "deleteSessionWithStats",
  "purgeDeletedSessionSidecars",
  "resetSession",
  "clearSessionMessages",
  "deleteMessage",
  "deleteMessageWithStats",
  "compareAndSwapSessionMemoryCheckpoint",
] as const satisfies readonly (keyof SessionStore)[];

export const LOCAL_PROJECT_METHODS = [
  "list",
  "catalog",
  "delete",
  "get",
  "create",
  "browseFolders",
  "createSession",
] as const satisfies readonly (keyof RuntimeProjectService)[];

export const LOCAL_ATTACHMENT_METHODS = [
  "saveAttachment",
  "validateAttachmentReferences",
  "resolveAttachment",
  "deleteAttachment",
  "deleteSessionAttachments",
] as const satisfies readonly (keyof RuntimeAttachmentStore)[];

export const LOCAL_SCHEDULER_METHODS = [
  "tick",
  "create",
  "list",
  "get",
  "update",
  "pause",
  "resume",
  "cancel",
  "runNow",
  "deleteSession",
  "listRuns",
] as const satisfies readonly (keyof SchedulerService)[];

export const LOCAL_AUTOMATION_METHODS = [
  "listAttachmentOwners",
  "list",
  "create",
  "createDraftPlan",
  "applyDraftPlan",
  "getDraft",
  "deleteDraft",
  "archive",
  "restore",
  "getPublishedDefinition",
  "updateDraft",
  "getSavedAgent",
  "listSavedAgents",
  "saveAgentFromDraft",
  "validate",
  "catalog",
  "getGrant",
  "replaceGrant",
  "publish",
  "activate",
  "pause",
  "runNow",
  "listRuns",
  "getRun",
  "getStepEvidence",
  "stopRun",
  "rerun",
] as const satisfies readonly (keyof AutomationService)[];

export const LOCAL_BUILTIN_SKILL_METHODS = [
  "list", "get", "setEnabled",
] as const satisfies readonly (keyof BuiltinSkillManagementService)[];

export const LOCAL_PERSONAL_SKILL_METHODS = [
  "list", "get", "create", "updateContent", "archive", "restore",
] as const satisfies readonly (keyof PersonalSkillManagementService)[];

export const LOCAL_INFORMATION_BASKET_METHODS = [
  "captureChatUpload", "registerChatUpload",
  "list", "updateSettings", "browseFiles", "addSources", "removeSource", "refreshSource", "relinkSource",
] as const satisfies readonly (keyof InformationBasketService)[];

type ServiceTarget = Record<string, unknown>;

function selectServiceMethod(
  target: unknown,
  method: string,
  methods: readonly string[],
): (...args: unknown[]) => unknown {
  if (!methods.includes(method))
    throw new Error("local_runtime_method_unknown");
  if (!target) throw new Error("local_runtime_service_unavailable");
  const selected = (target as ServiceTarget)[method];
  if (typeof selected !== "function")
    throw new Error("local_runtime_method_unavailable");
  return selected.bind(target) as (...args: unknown[]) => unknown;
}

export async function dispatchLocalServiceCall(
  services: RuntimeEnvironmentServices,
  method: string,
  args: readonly unknown[],
  customSessions?: Pick<SessionStore, "getAllSessions">,
): Promise<unknown> {
  const [service, operation, extra] = method.split(".");
  if (!operation || extra) throw new Error("local_runtime_method_unknown");
  if (service === "informationBasket")
    return selectServiceMethod(services.informationBasket, operation, LOCAL_INFORMATION_BASKET_METHODS)(...args);
  if (service === "personalSkills")
    return selectServiceMethod(services.personalSkills, operation, LOCAL_PERSONAL_SKILL_METHODS)(...args);
  if (service === "builtinSkills")
    return selectServiceMethod(services.builtinSkills, operation, LOCAL_BUILTIN_SKILL_METHODS)(...args);
  if (method === "sessions.listOrdinary") return listOrdinarySessionPage(services.config.paths, args, customSessions);
  if (service === "sessions")
    return selectServiceMethod(
      services.sessions,
      operation,
      LOCAL_SESSION_METHODS,
    )(...args);
  if (service === "projects")
    return selectServiceMethod(
      services.projects,
      operation,
      LOCAL_PROJECT_METHODS,
    )(...args);
  if (service === "attachments")
    return selectServiceMethod(
      services.attachments,
      operation,
      LOCAL_ATTACHMENT_METHODS,
    )(...args);
  if (service === "scheduler")
    return selectServiceMethod(
      services.scheduler,
      operation,
      LOCAL_SCHEDULER_METHODS,
    )(...args);
  if (service === "automations")
    return selectServiceMethod(
      services.automations,
      operation,
      LOCAL_AUTOMATION_METHODS,
    )(...args);
  throw new Error("local_runtime_method_unknown");
}

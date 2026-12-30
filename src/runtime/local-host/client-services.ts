import type { PersonalSkillManagementService } from "../knowledge-skills/personal-contracts.js";
import type { BuiltinSkillManagementService } from "../knowledge-skills/builtin-management.js";
import type { SessionStore } from "../ports.js";
import type { RuntimeProjectService } from "../projects/contracts.js";
import type { RuntimeAttachmentStore } from "../attachments/store.js";
import type { SchedulerService } from "../scheduler/contracts.js";
import type { AutomationService } from "../automations/service.js";
import type { LocalRuntimeCallHandler } from "./contracts.js";
import { bindManagedSessionAttachmentDeletion } from "../session/session-attachment-deletion.js";
import {
  LOCAL_PERSONAL_SKILL_METHODS,
  LOCAL_BUILTIN_SKILL_METHODS,
  LOCAL_SESSION_METHODS,
  LOCAL_PROJECT_METHODS,
  LOCAL_ATTACHMENT_METHODS,
  LOCAL_SCHEDULER_METHODS,
  LOCAL_AUTOMATION_METHODS,
} from "./app-service-dispatch.js";

/** Projections of owner APIs; lifecycle remains with the managed application. */
export function createLocalServiceClients(call: LocalRuntimeCallHandler) {
  const service = <T>(prefix: string, methods: readonly string[]): T =>
    Object.fromEntries(
      methods.map((method) => [
        method,
        (...args: unknown[]) => call(`${prefix}.${method}`, args),
      ]),
    ) as T;
  const sessions = service<SessionStore>("sessions", LOCAL_SESSION_METHODS);
  const attachments = service<RuntimeAttachmentStore>(
    "attachments",
    LOCAL_ATTACHMENT_METHODS,
  );
  const scheduler = service<Omit<SchedulerService, "start" | "stop">>(
    "scheduler",
    LOCAL_SCHEDULER_METHODS,
  );
  const automations = service<AutomationService>(
    "automations",
    LOCAL_AUTOMATION_METHODS,
  );
  bindManagedSessionAttachmentDeletion(sessions, attachments);
  const projects = service<RuntimeProjectService>(
    "projects",
    LOCAL_PROJECT_METHODS,
  );
  const personalSkills = service<PersonalSkillManagementService>(
    "personalSkills", LOCAL_PERSONAL_SKILL_METHODS,
  );
  const builtinSkills = service<BuiltinSkillManagementService>("builtinSkills", LOCAL_BUILTIN_SKILL_METHODS);
  return { sessions, attachments, scheduler, automations, projects, personalSkills, builtinSkills };
}

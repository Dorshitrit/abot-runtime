import { isToolPermissionMode, type ToolPermissionMode } from "../capabilities/tool-permission-mode.js";
import { AutomationSessionLockedError, hasAutomationSessionOrigin } from "./automation-session-origin.js";
import type { SessionCreationOptions } from "./project-binding.js";
import type { SessionRecord } from "./types.js";

export function sessionToolPermissionMode(session: Pick<SessionRecord, "toolPermissionMode">): ToolPermissionMode {
  return isToolPermissionMode(session.toolPermissionMode) ? session.toolPermissionMode : "ask";
}

function checkedMode(value: unknown): ToolPermissionMode {
  if (!isToolPermissionMode(value)) throw new Error("invalid_tool_permission_mode");
  return value;
}

export function sessionPermissionCreationFields(options: SessionCreationOptions): Pick<SessionRecord, "toolPermissionMode"> {
  if (options.toolPermissionMode === undefined) return {};
  return { toolPermissionMode: checkedMode(options.toolPermissionMode) };
}

/** Runs under the session mutation queue. A preference edit is not conversation activity. */
export async function commitSessionToolPermissionMode(
  session: SessionRecord | null, mode: ToolPermissionMode, save: (record: SessionRecord) => void | Promise<void>,
): Promise<ToolPermissionMode | null> {
  const next = checkedMode(mode);
  if (!session) return null;
  if (hasAutomationSessionOrigin(session)) throw new AutomationSessionLockedError();
  if (session.toolPermissionMode !== next) await save({ ...session, toolPermissionMode: next });
  return next;
}

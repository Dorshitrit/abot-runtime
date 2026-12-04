import { AGENT_REMOTE_FIELDS } from "../runtime/agents/remote-workspace-input.js";

const fields: Readonly<Record<string, readonly string[]>> = {
  "authority.capabilities.request": [],
  "agents.subscribe.request": [], "agents.unsubscribe.request": [],
  "spark.chat.open.request": [],
  run_request: ["requestId", "sessionId", "input", "text", "agentMode", "modelPreference", "reasoningPreference", "toolPermissionMode", "attachments", "approvalMode"],
  steer_request: ["requestId", "steerId", "text"],
  tool_approval_response: ["approvalId", "approved", "reason"],
  subscribe_request: ["requestId"],
  "request.events.request": ["requestId", "afterSeq"],
  "request.approvals.request": ["sessionId", "requestId"],
  "request.approval.decide.request": ["sessionId", "requestId", "approvalId", "approved", "reason", "generation", "waitId", "revision", "commandId"],
  "session.list.request": ["limit", "cursor"],
  "session.snapshot.request": ["sessionId", "afterMessageId", "includeRequests"],
  "session.delete.request": ["sessionId"], "session.messages.clear.request": ["sessionId"],
  "session.message.delete.request": ["sessionId", "messageId"],
  "attachment.upload.request": ["sessionId", "requestId", "mimeType", "kind", "name", "data"],
  "attachment.fetch.request": ["sessionId", "attachment"],
};
const identifiers = ["sessionId", "steerId", "targetAgentId", "clientMessageId"];
const id = /^[A-Za-z0-9_.:-]{1,128}$/;
export { REMOTE_AUTHORITY_FEATURE } from "./remote-authority/index.js";
export const PHONE_OWNER_MODES = ["ask", "full_access", "full_plus"] as const;

/** The phone owns remote intent; relay fields cannot expand the supported remote API. */
export function prepareAuthenticatedCommand(command: Record<string, unknown>, correlationId: string): Record<string, unknown> {
  const type = command.type;
  if (typeof type !== "string") throw new Error("remote_command_unsupported");
  const allowed = Object.hasOwn(fields, type) ? fields[type] : Object.hasOwn(AGENT_REMOTE_FIELDS, type) ? AGENT_REMOTE_FIELDS[type] : undefined;
  if (!allowed) throw new Error("remote_command_unsupported");
  const keys = new Set(["type", ...allowed]);
  // Runtime agent validators describe their internal allowedModes field too.
  keys.delete("allowedModes");
  for (const key of Object.keys(command)) if (!keys.has(key)) throw new Error("remote_command_field_invalid");
  for (const key of identifiers) {
    if (command[key] !== undefined && (typeof command[key] !== "string" || !id.test(command[key] as string)))
      throw new Error("remote_command_identity_invalid");
  }
  // Request IDs are opaque owner identities; legacy recovery preserves whitespace.
  if (command.requestId !== undefined && (typeof command.requestId !== "string" ||
      !command.requestId.trim() || command.requestId.length > 128))
    throw new Error("remote_command_identity_invalid");
  if (command.toolPermissionMode !== undefined && !(PHONE_OWNER_MODES as readonly unknown[]).includes(command.toolPermissionMode))
    throw new Error("remote_command_permission_invalid");
  return { ...command, ...(type.endsWith(".request") ? { correlationId } : {}),
    ...(Object.hasOwn(AGENT_REMOTE_FIELDS, type) ? { allowedModes: [...PHONE_OWNER_MODES] } : {}) };
}

export function isRemoteEvent(message: Record<string, unknown>) {
  return ["token", "event", "completed", "failed", "session_message", "agents.changed", "agents.subscription.invalidated"].includes(String(message.type));
}

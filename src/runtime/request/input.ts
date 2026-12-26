import {
  isToolPermissionMode,
  resolveToolPermissionMode,
  type ToolPermissionMode,
} from "../../capabilities/tool-permission-mode.js";
import type { RunRequestMessage } from "./contracts.js";

export function sessionCreationForRequest(msg: RunRequestMessage) {
  if (msg.initializeSessionPermission !== true || !isToolPermissionMode(msg.toolPermissionMode)) return undefined;
  return { toolPermissionMode: msg.toolPermissionMode };
}

export function parseRequestInput(msg: RunRequestMessage): {
  requestId: string;
  sessionId: string;
  prompt: string;
  rawAttachments: unknown;
  sessionCreation?: ReturnType<typeof sessionCreationForRequest>;
  rawAgentMode: unknown;
  rawModelPreference: unknown;
  rawReasoningPreference?: unknown;
  toolPermissionMode: ToolPermissionMode;
} {
  return {
    requestId: msg.requestId,
    sessionId: typeof msg.sessionId === "string" ? msg.sessionId.trim() : "",
    prompt:
      typeof msg.input === "string"
        ? msg.input
        : typeof msg.text === "string"
          ? msg.text
          : "",
    rawAttachments: msg.attachments,
    sessionCreation: sessionCreationForRequest(msg),
    rawAgentMode: msg.agentMode,
    rawModelPreference: msg.modelPreference,
    rawReasoningPreference: msg.reasoningPreference,
    toolPermissionMode: resolveToolPermissionMode(msg.toolPermissionMode),
  };
}

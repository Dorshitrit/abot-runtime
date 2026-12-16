import type { ConversationFileReference } from "./conversation-file-reference.js";
export interface ToolActivityField {
  label: string;
  value: string;
}

export interface ConversationToolAction {
  command?: { generation: string; executionId: string; exitCode?: number; processStatus?: string; notStarted?: true };
  fileReference?: ConversationFileReference;
  skillRead?: true;
  id: string;
  tool: string;
  executorRole?: string;
  presentationRole?: "execution_agent" | "auditor";
  roleCallId?: string;
  title: string;
  activityGroup?: { title: string; kind: "read" | "update" | "action"; icon: string };
  target: string;
  status:
    | "preparing"
    | "running"
    | "awaiting_approval"
    | "tool_requested"
    | "recorded"
    | "completed"
    | "failed"
    | "empty"
    | "unchanged"
    | "incomplete";
  statusLabel: string;
  intent: string;
  sent: ToolActivityField[];
  received: ToolActivityField[];
  preview: string;
  previewTruncated: boolean;
  executed: boolean;
  partial: boolean;
  legacy: boolean;
  count: number;
}

export declare function buildConversationToolActions(input: {
  requestId: string;
  events?: Record<string, unknown>[];
  streaming?: boolean;
}): ConversationToolAction[];
export declare function summarizeConversationTools(
  actions: ConversationToolAction[],
): string;

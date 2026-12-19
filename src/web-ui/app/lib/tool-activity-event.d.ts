import type { ConversationFileReference } from "./conversation-file-reference.js";
import type { ConversationToolAction, ToolActivityField } from "./tool-activity-model.js";

export interface ToolActivityEvent {
  command?: ConversationToolAction["command"];
  fileReference?: ConversationFileReference;
  scheduleCreated?: {
    id: string;
    title: string;
    mode: "ask" | "full_access" | "full_plus";
    kind: string;
    firstRunAt: string;
    timeZone: string;
  };
  skillRead?: true;
  sandboxCommand?: true;
  name: string;
  tool: string;
  activityTitle?: string;
  activityGroup?: ConversationToolAction["activityGroup"];
  executionId: string;
  executorRole: string;
  presentationRole?: "execution_agent" | "auditor";
  roleCallId: string;
  payloadStage?: number;
  payloadStageCount?: number;
  beforeExternalExecution: boolean;
  intent: string;
  target: string;
  sent: ToolActivityField[];
  received: ToolActivityField[];
  preview: string;
  previewTruncated: boolean;
  partial: boolean;
  outcome: "unchanged" | "empty" | "completed";
  ok: boolean | null;
  error: string;
}

export declare function projectToolActivityEvent(
  message: Record<string, unknown>,
): ToolActivityEvent | null;

import type {
  ConversationMemoryWrite,
  LongTermMemoryRecord,
  LongTermMemoryStatus,
  MemoryRecordWithConversationWrite,
} from "../contracts.js";
import type { CONVERSATION_WRITE_OWNER } from "../conversation-write.js";
import type { LearningCandidateRecord } from "../maturation/contracts.js";

const memoryManagementErrorCodes = [
  "long_term_memory_disabled",
  "long_term_memory_management_conflict",
  "long_term_memory_management_duplicate",
  "long_term_memory_management_input_invalid",
  "long_term_memory_management_not_found",
  "long_term_memory_management_sensitive_data",
  "long_term_memory_unavailable",
] as const;

export type LongTermMemoryManagementErrorCode =
  (typeof memoryManagementErrorCodes)[number];

export function isLongTermMemoryManagementErrorCode(
  value: unknown,
): value is LongTermMemoryManagementErrorCode {
  return memoryManagementErrorCodes.some((code) => code === value);
}

export type MemoryManagementSource = "web_ui" | "management_api";

export type LongTermMemoryManagementContext = Readonly<{
  abortSignal: AbortSignal;
  debugRequestId?: string;
  [CONVERSATION_WRITE_OWNER]?: Pick<ConversationMemoryWrite, "sessionId" | "requestId">;
}>;

export type MemoryListInput = Readonly<{
  limit?: number;
  offset?: number;
  origin?: "passive_observation";
}>;

export type MemoryListItem = LongTermMemoryRecord & Readonly<{ savedFromChat?: true }>;

export type MemoryListResult = Readonly<{
  items: readonly MemoryListItem[];
  total: number;
}>;

export type MemorySearchInput = MemoryListInput &
  Readonly<{
    query: string;
    context: LongTermMemoryManagementContext;
  }>;

export type MemorySearchResult = MemoryListResult;

export type MemoryCreateInput = Readonly<{
  content: string;
  tags: readonly string[];
  source: MemoryManagementSource;
  context: LongTermMemoryManagementContext;
  /** Atomically replace this exact candidate with the explicitly saved fact. */
  supersedesCandidate?: Pick<LearningCandidateRecord, "id" | "revision">;
}>;

export type MemoryCreateResult = Readonly<{
  record: LongTermMemoryRecord;
}>;

export type MemoryUpdateInput = Readonly<{
  id: string;
  expectedUpdatedAt: string;
  content: string;
  tags: readonly string[];
  context: LongTermMemoryManagementContext;
  supersedesCandidate?: Pick<LearningCandidateRecord, "id" | "revision">;
}>;

export type MemoryUpdateResult = Readonly<{
  record: LongTermMemoryRecord;
  updated: boolean;
}>;

export type MemoryDeleteInput = Readonly<{
  id: string;
}>;

export type MemoryDeleteResult = Readonly<{
  deleted: boolean;
}>;

export type MemoryCandidateActionInput = Readonly<{ id: string; revision: number }>;
export type MemoryCandidatePromoteInput = MemoryCandidateActionInput & Readonly<{
  source: MemoryManagementSource;
  context: LongTermMemoryManagementContext;
}>;

export type LongTermMemoryManagementService = Readonly<{
  status(): Promise<LongTermMemoryStatus>;
  list(input?: MemoryListInput): Promise<MemoryListResult>;
  listSessionMemories?(sessionId: string): Promise<readonly MemoryRecordWithConversationWrite[]>;
  search(input: MemorySearchInput): Promise<MemorySearchResult>;
  create(input: MemoryCreateInput): Promise<MemoryCreateResult>;
  update(input: MemoryUpdateInput): Promise<MemoryUpdateResult>;
  delete(input: MemoryDeleteInput): Promise<MemoryDeleteResult>;
  promoteCandidate?(input: MemoryCandidatePromoteInput): Promise<MemoryCreateResult>;
  deleteCandidate?(input: MemoryCandidateActionInput): Promise<MemoryDeleteResult>;
}>;

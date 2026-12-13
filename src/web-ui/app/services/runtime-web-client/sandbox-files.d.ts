export interface ConversationSandboxScope {
  environmentId: string;
  sessionId: string;
  requestId: string;
}
export interface ConversationSandboxFile {
  path: string;
  executionId: string;
  operation: "created" | "modified" | "deleted";
  rename?: {from: string; to: string};
  state: "temporary" | "pending" | "applied" | "patch-only" | "unavailable";
  writeOutcomeUnconfirmed?: true;
  downloadOnlyReason?: string;
  previewUrl?: string;
  downloadUrl?: string;
  revealUrl?: string;
  revealToken?: string;
  revealLabel?: string;
  applyUrl?: string;
  applyToken?: string;
  discardUrl?: string;
  discardToken?: string;
  patchUrl?: string;
}
export interface CommandResult {
  executionId: string;
  tool: "exec" | "exec_wait" | "exec_cancel";
  exitCode?: number;
  appliedFiles?: number;
  processStatus?: string;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}
export interface ConversationSandboxFileClient {
  loadCommandResults(scope: ConversationSandboxScope & { generation: string }, signal?: AbortSignal): Promise<CommandResult[]>;
  listSandboxFiles(scope: ConversationSandboxScope, signal?: AbortSignal): Promise<ConversationSandboxFile[]>;
  readSandboxFile(scope: ConversationSandboxScope, address: string, signal?: AbortSignal): Promise<{
    content: string; before?: string | null; after?: string | null;
  }>;
  downloadSandboxFile(scope: ConversationSandboxScope, address: string, signal?: AbortSignal): Promise<Blob>;
}
export declare function createSandboxFileRequests(options: {
  getConfig?: () => Record<string, unknown> | null;
  requestApi: (path: string, options: RequestInit) => Promise<unknown>;
  resolveApiPath: (path: string) => string;
  origin: string;
  fetchImpl: typeof fetch;
}): ConversationSandboxFileClient;

import { join } from "node:path";
import { AGENT_WORK_SOURCE_ID } from "../../runtime/command-sandbox/agent-work-source.js";
import { digest } from "../../runtime/command-sandbox/review/contracts.js";
import { readSandboxReview } from "../../runtime/command-sandbox/review/store.js";
import { readRetainedSessionFiles } from "../../runtime/command-sandbox/workspace/session.js";
import { projectSessionRuntimePaths } from "../../runtime/projects/session-paths.js";
import type { RuntimePaths } from "../../runtime/ports.js";
import type { SessionRecord } from "../../sessions/types.js";
import { ConversationFileError } from "./conversation-file-format.js";
import { conversationSandboxReceipts } from "./conversation-sandbox-receipts.js";
import type { RuntimeEnvironmentRegistry } from "./environment-registry.js";

type Receipt = Awaited<ReturnType<typeof conversationSandboxReceipts>>[number];
type RecordedFile = NonNullable<Receipt["files"]>[number];
type Review = Awaited<ReturnType<typeof readSandboxReview>>;
export type SandboxFileRow = {
  path: string; operation: "created" | "modified" | "deleted";
  state: "temporary" | "pending" | "applied" | "patch-only" | "unavailable";
  recorded?: RecordedFile; snapshot?: Review["files"][number]; reviewIndex?: number; retainedText?: string;
};
export type SandboxFileGroup = {receipt: Receipt; review?: Review; rows: SandboxFileRow[]};
export type ConversationSandboxScope = {
  stateDir: string; session: SessionRecord; generation: string; paths: RuntimePaths; receipts: Receipt[];
};
export function missingFile(): never {
  throw new ConversationFileError("conversation_file_unavailable", 404, "This file is unavailable in this conversation.");
}

export type SandboxFileRegistry = Pick<RuntimeEnvironmentRegistry, "environmentConfig" | "get" | "setupRequirement">;

export async function readConversationSandboxScope(registry: SandboxFileRegistry, fallback: string,
  environmentId: string, sessionId: string, requestId: string): Promise<ConversationSandboxScope> {
  const config = registry.environmentConfig();
  if (!(config ? config.environments.some(item => item.id === environmentId) : environmentId === fallback) ||
      registry.setupRequirement(environmentId)) missingFile();
  const {services} = registry.get(environmentId);
  const session = await services.sessions.getSessionById(sessionId);
  if (!session || session.id !== sessionId) missingFile();
  const request = session.requests?.find(r => r.requestId === requestId && r.sessionId === sessionId);
  if (!request?.generation) missingFile();
  const paths = projectSessionRuntimePaths(services.config.paths, session);
  const stateDir = join(paths.runtimeDir, "command-sandbox");
  return {stateDir, session, generation: request.generation, paths,
    receipts: await conversationSandboxReceipts(session, requestId, stateDir, paths.agentWorkDir)};
}

/** A saved review belongs to the selected project, or to the agent work folder of a projectless session. */
function reviewBelongsToSessionSource(scope: ConversationSandboxScope, review: Review): boolean {
  const project = scope.session.project;
  if (project) return review.sourceRoot === project.directory && (!review.projectId || review.projectId === project.id);
  return review.sourceRoot === scope.paths.agentWorkDir && (!review.projectId || review.projectId === AGENT_WORK_SOURCE_ID);
}

async function readBoundReview(scope: ConversationSandboxScope, receipt: Receipt, signal?: AbortSignal) {
  if (!receipt.changeSetId) return;
  let review: Review;
  const project = scope.session.project;
  try {
    review = await readSandboxReview(scope.stateDir, receipt.changeSetId, project && signal ? {...project, signal} : undefined);
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  if (review.exportOnly) {
    if (scope.session.project || review.sessionKey !== digest("sandbox-session\0" + scope.session.id)) missingFile();
  } else if (!reviewBelongsToSessionSource(scope, review)) missingFile();
  return review;
}

function rowState(file: SandboxFileRow["snapshot"], temporary: boolean, applied: boolean): SandboxFileRow["state"] {
  if (temporary) return "temporary";
  if (!file) return applied ? "applied" : "unavailable";
  if (file.status === "applied") return "applied";
  if (file.status === "applying") return "unavailable";
  return file.downloadOnly ? "patch-only" : "pending";
}

export async function readConversationSandboxGroup(scope: ConversationSandboxScope, receipt: Receipt, signal?: AbortSignal): Promise<SandboxFileGroup> {
  if (receipt.source === "companion") {
    return {receipt, rows: [{path: "Changes on paired computer", operation: "modified",
      state: receipt.hostId && receipt.connectionId && receipt.changeSetId ? "patch-only" : "unavailable"}]};
  }
  const review = await readBoundReview(scope, receipt, signal);
  const indexed = new Map(review?.files.map((file, index) => [file.path, {file, index}]));
  const files = receipt.files ?? review?.files ?? [];
  const expected = new Map<string, {sha256: string; version: string}>();
  if (!review && receipt.temporary && !scope.session.project) {
    for (const file of receipt.files ?? [])
      if (file.state === "temporary" && file.sha256 && file.fileVersion)
        expected.set(file.path, {sha256: file.sha256, version: file.fileVersion});
  }
  const retained = expected.size ? await readRetainedSessionFiles(scope.stateDir, scope.session.id, expected) : undefined;
  const rows = files.map((item, index): SandboxFileRow => {
    const recorded = receipt.files?.[index];
    const entry = indexed.get(item.path);
    const file = entry?.file;
    const retainedText = retained?.get(item.path);
    const state = rowState(file, retainedText !== undefined || Boolean(file && review?.exportOnly), recorded?.state === "applied");
    const operation = recorded?.operation ?? (file?.after === null ? "deleted" : file?.before === null ? "created" : "modified");
    return {path: item.path, operation, state, recorded, snapshot: file, reviewIndex: entry?.index, retainedText};
  });
  return {receipt, review, rows};
}

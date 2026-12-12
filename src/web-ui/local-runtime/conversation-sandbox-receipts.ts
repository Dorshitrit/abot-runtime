import { isHostIdentifier } from "../../computer-access/companion/protocol.js";
import { readConversationFiles, type SandboxConversationFile } from "../../runtime/command-sandbox/review/conversation-files.js";
import { readExecutionToolObservation } from "../../sessions/memory/execution-observation.js";
import type { SessionRecord } from "../../sessions/types.js";
import type { SandboxProjectIdentity } from "../../runtime/command-sandbox/request-authority.js";
import { isAgentWorkSource } from "../../runtime/command-sandbox/agent-work-source.js";

export type ConversationSandboxReceipt = {
  executionId: string; source: "local" | "companion"; changeSetId?: string;
  files?: SandboxConversationFile[]; hostId?: string; connectionId?: string; temporary: boolean; projectIdentity?: SandboxProjectIdentity;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const reference = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

function historicalResults(session: SessionRecord, requestId: string) {
  const results = new Map<string, Record<string, unknown>>(), ambiguous = new Set<string>();
  for (const message of session.messages) {
    if (message.role !== "assistant" || message.source !== "request" || message.kind !== "terminal" || message.requestId !== requestId) continue;
    for (const entry of readExecutionToolObservation(message)?.results ?? []) {
      const result = record(entry), adapter = record(result?.adapterResult);
      if (adapter?.kind !== "registered_tool_execution_result_v1" || adapter.authority !== "registered_plugin" || adapter.status !== "executed") continue;
      const tool = record(adapter.result);
      if (tool && typeof result?.executionId === "string") {
        if (results.has(result.executionId)) ambiguous.add(result.executionId);
        results.set(result.executionId, tool);
      }
    }
  }
  for (const id of ambiguous) results.delete(id);
  return results;
}

type SessionSource = Readonly<{session: SessionRecord; agentWorkDirectory?: string}>;

/** A selected project saves its files. A projectless session saves into the agent work folder or keeps temporary files. */
function receiptMatchesSessionSource(source: SessionSource, temporary: boolean): boolean {
  if (source.session.project) return !temporary;
  if (temporary) return true;
  return Boolean(source.agentWorkDirectory);
}

/** A projectless manifest that names its source must name this environment's agent work folder. */
function manifestSourceMatchesSession(source: SessionSource, identity: SandboxProjectIdentity | undefined): boolean {
  if (!identity || source.session.project) return true;
  return isAgentWorkSource(identity) && identity.directory === source.agentWorkDirectory;
}

/** Read the host event for this execution. Old sessions retained the same receipt in structured tool observations. */
export async function conversationSandboxReceipts(session: SessionRecord, requestId: string, stateDir: string,
  agentWorkDirectory?: string): Promise<ConversationSandboxReceipt[]> {
  const source: SessionSource = {session, agentWorkDirectory};
  const request = session.requests?.find(item => item.requestId === requestId && item.sessionId === session.id);
  if (!request) return [];
  let history: ReturnType<typeof historicalResults> | undefined;
  const receipts: ConversationSandboxReceipt[] = [];
  const completions = request.events.filter(event => event.type === "event" && event.requestId === requestId &&
    event.payload.name === "tool.completed" && event.payload.requestId === requestId &&
    event.payload.sessionId === session.id && (!request.generation || event.payload.generation === request.generation));
  const seen = new Set<unknown>(), ambiguous = new Set<unknown>();
  for (const {payload} of completions) {
    if (seen.has(payload.executionId)) ambiguous.add(payload.executionId);
    seen.add(payload.executionId);
  }
  for (const {payload} of completions) {
    const {tool, executionId} = payload;
    if ((tool !== "exec" && tool !== "exec_wait" && tool !== "system_command") || typeof executionId !== "string") continue;
    if (ambiguous.has(executionId)) continue;
    const meta = record(payload.meta);
    const current = record(meta?.sandboxFiles);
    if (!current && meta?.commandSandbox !== true && meta?.sandboxRequired !== true) continue;
    const companion = tool === "system_command" && meta?.transport === "host_companion";
    let changeSetId = current?.changeSetId, temporary = current?.temporary === true;
    if (current) {
      if (current.source !== (companion ? "companion" : "local")) continue;
      if (!companion && reference(current.fileReceiptId)) {
        const manifest = await readConversationFiles(stateDir, session.id, requestId, current.fileReceiptId).catch(() => undefined);
        const manifestBelongsToSession = manifest !== undefined && receiptMatchesSessionSource(source, temporary) &&
          manifestSourceMatchesSession(source, manifest.projectIdentity);
        if (manifest && manifestBelongsToSession && manifest.temporary === temporary && manifest.changeSetId === changeSetId) {
          receipts.push({executionId, source: "local", temporary, changeSetId: manifest.changeSetId, files: manifest.files,
            ...(manifest.projectIdentity ? {projectIdentity: manifest.projectIdentity} : {})});
          continue;
        }
        // An unavailable or differently bound manifest cannot authorize a fallback review.
        continue;
      }
    } else {
      history ??= historicalResults(session, requestId);
      const result = history.get(executionId), data = record(result?.data);
      if (result?.tool !== tool || !data || (companion !== (data.changeSetLocation === "companion"))) continue;
      if (tool === "exec" && data.sandboxed !== true) continue;
      changeSetId = data.changeSetId;
      temporary = record(data.workspace)?.temporary === true;
    }
    if (!reference(changeSetId)) continue;
    if (companion) {
      const {hostId, connectionId} = current ?? {};
      if (current && (!isHostIdentifier(hostId) || !isHostIdentifier(connectionId))) continue;
      receipts.push({executionId, source: "companion", temporary: false, changeSetId,
        ...(isHostIdentifier(hostId) && isHostIdentifier(connectionId) ? {hostId, connectionId} : {})});
    } else if (receiptMatchesSessionSource(source, temporary)) {
      receipts.push({executionId, source: "local", temporary, changeSetId});
    }
  }
  return receipts;
}

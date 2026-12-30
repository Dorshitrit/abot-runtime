import { createHash } from "node:crypto";
import type { ToolRequestState } from "../../../capabilities/tool-request-resources.js";
import { matchesToolSelectionId } from "../../../shared/tool-selection.js";
import type { SessionRecord } from "../../../sessions/types.js";
import { chatAttachmentContext, collectChatFiles, type ChatFile } from "../../attachments/catalog.js";
import type { RuntimeAttachmentStore } from "../../attachments/store.js";
import type { RuntimeModelExecutionPolicy } from "../../config/model-execution-policy.js";
import type { RuntimeConfig } from "../../ports.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import type { RequestSessionStore } from "../../request/session-store.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import { chatAttachmentModule } from "./tool-module.js";

const key = "chat_attachments_v1";
type Request = Readonly<{
  config?: RuntimeConfig;
  seed: Pick<RequestExecutionSeed, "requestId" | "sessionId" | "scheduledExecution" | "automationOutputContract" |
    "executionPolicySelection" | "effectPersistence">;
  state: ToolRequestState;
  resumed: boolean;
  currentProfile?: RuntimeModelExecutionPolicy;
  automation: boolean;
  persisted?: SessionRecord;
  sessions: Pick<RequestSessionStore, "getSessionById">;
  store?: RuntimeAttachmentStore;
}>;

function denied({ config, seed, currentProfile }: Request): boolean {
  const selectors = [...(config?.plugins?.deny ?? []), ...(seed.executionPolicySelection?.plugins?.deny ?? []),
    ...(currentProfile?.plugins?.deny ?? [])];
  return selectors.some(id => matchesToolSelectionId("", CORE_TOOL_CONTRACTS.chatAttachments.name, id));
}

function catalogIdentity(files: readonly ChatFile[]) {
  return createHash("sha256").update(JSON.stringify(files.map(({messageId, reference}) =>
    [messageId, reference.id, reference.storageRef, reference.mimeType, reference.name, reference.size]))).digest("hex");
}

type Snapshot = { owner: string; turnId: string; identity: string; hashes: [string, string][] };

function savedCatalog(value: unknown, owner: string): Snapshot | undefined {
  if (!value || typeof value !== "object") return;
  const record = value as Partial<Snapshot>;
  if (record.owner !== owner || typeof record.turnId !== "string" || typeof record.identity !== "string" ||
      !Array.isArray(record.hashes) || !record.hashes.every(pair => Array.isArray(pair) && pair.length === 2 &&
        typeof pair[0] === "string" && typeof pair[1] === "string")) return;
  return record as Snapshot;
}

/** Restore a frozen grant from the same user turn. Old waits never gain a new reader.
 * The snapshot carries only owner, identity and page continuity, never document bodies. */
export async function prepareChatAttachments(input: Request) {
  const { seed, sessions, state, store, resumed } = input;
  const { sessionId, requestId } = seed;
  const owner = JSON.stringify([input.config?.runtimeId, sessionId, requestId]);
  const pending = state.read(key);
  const saved = savedCatalog(pending, owner);
  let snapshot = (): unknown => null;
  if (pending !== undefined) state.register(key, { snapshot: () => snapshot() });
  if (resumed && !saved) return;
  if (seed.scheduledExecution || seed.automationOutputContract || seed.effectPersistence || input.automation) return;
  const session = resumed ? await sessions.getSessionById?.(sessionId) : input.persisted;
  if (!session || session.id !== sessionId || session.automationOrigin) return;
  const turnId = saved?.turnId ?? session.messages.at(-1)?.id;
  if (!turnId) return;
  const files = collectChatFiles(session, turnId, requestId);
  if (!files.length) return;
  const identity = catalogIdentity(files);
  if (saved && saved.identity !== identity) return;
  if (denied(input) || !store || !sessions.getSessionById)
    return { context: chatAttachmentContext(files.filter(file => file.current), false) };

  const hashes = new Map(saved?.hashes);
  snapshot = () => ({ owner, turnId, identity, hashes: [...hashes] });
  if (pending === undefined) state.register(key, { snapshot });
  async function liveFiles() {
    const live = await sessions.getSessionById!(sessionId);
    if (!live || live.id !== sessionId || live.automationOrigin) return [];
    const current = collectChatFiles(live, turnId!, requestId);
    return catalogIdentity(current) === identity ? current : [];
  }
  return {
    context: chatAttachmentContext(files, true),
    module: chatAttachmentModule({ sessionId, store, liveFiles, hashes }),
  };
}

import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { readObservedRegularFile } from "../../plugin-sdk/files.js";
import { DEFAULT_MAX_ATTACHMENT_BYTES, fileStoreRoot, type RuntimeAttachmentStore } from "./store.js";
import { extractAttachmentText } from "./extract-text.js";
import type { ChatFile } from "./catalog.js";

export class ChatReadError extends Error {}

async function ownedBytes(
  store: RuntimeAttachmentStore, sessionId: string, { reference }: ChatFile, signal?: AbortSignal,
) {
  const [validated] = await store.validateAttachmentReferences([reference], { sessionId });
  if (!validated || validated.id !== reference.id || validated.storageRef !== reference.storageRef ||
      validated.mimeType !== reference.mimeType || validated.kind !== "file") throw new ChatReadError("attachment_unavailable");
  const { absolutePath, metadata } = await store.resolveAttachment(validated);
  if (metadata.storageRef !== validated.storageRef || metadata.id !== validated.id ||
      metadata.mimeType !== validated.mimeType || metadata.kind !== "file") throw new ChatReadError("attachment_unavailable");
  const root = fileStoreRoot(store);
  let rootPath = dirname(absolutePath);
  if (root) {
    const canonicalRoot = await realpath(root);
    const expected = join(canonicalRoot, reference.storageRef);
    if (relative(root, absolutePath) !== reference.storageRef || await realpath(absolutePath) !== expected)
      throw new ChatReadError("attachment_unavailable");
    rootPath = join(canonicalRoot, sessionId);
  }
  const read = await readObservedRegularFile(absolutePath, {
    rootPath, maxBytes: DEFAULT_MAX_ATTACHMENT_BYTES, signal,
  }, info => info.nlink === 1n);
  if (!read.ok) throw new ChatReadError("attachment_unavailable");
  if (reference.size !== undefined && reference.size !== read.byteCount) throw new ChatReadError("attachment_changed");
  return read.bytes;
}

/** Reopen the authorized source for every page. Cache at most one extraction per request. */
export function createChatFileReader(store: RuntimeAttachmentStore, sessionId: string) {
  let cached: { key: string; text: string } | undefined;
  return async (file: ChatFile, signal?: AbortSignal) => {
    const bytes = await ownedBytes(store, sessionId, file, signal);
    signal?.throwIfAborted();
    const hash = createHash("sha256").update(bytes).digest("hex");
    const key = file.reference.mimeType + ":" + hash;
    if (cached?.key === key) return { text: cached.text, hash };
    try {
      const text = await extractAttachmentText(bytes, file.reference.mimeType, signal);
      cached = { key, text };
      return { text, hash };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && /^attachment_[a-z_]+$/u.test(error.message)) throw new ChatReadError(error.message);
      throw new ChatReadError("attachment_content_invalid");
    }
  };
}

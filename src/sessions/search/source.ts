import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertValidSessionId } from "../record/rules.js";
import type { SessionRecord } from "../types.js";
import { findSessionCandidates } from "./candidates.js";

const MAX_RECORD_BYTES = 64 * 1024 * 1024;

// Candidate filenames are untrusted. Reopen the current regular file for every
// page, including after approval. Never cache the transcript or follow a link.
async function readRecord(directory: string, id: string, signal?: AbortSignal) {
  assertValidSessionId(id);
  if (id.startsWith(".") || id.includes(":") || !(await lstat(directory)).isDirectory()) {
    throw new Error("session_unavailable");
  }
  const path = join(directory, id + ".json");
  const entry = await lstat(path);
  if (!entry.isFile()) throw new Error("session_unavailable");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino ||
        stat.size > MAX_RECORD_BYTES) throw new Error("session_unavailable");
    const record = JSON.parse(await file.readFile({encoding: "utf8", signal})) as SessionRecord;
    if (record.id !== id || typeof record.createdAt !== "string" || !Array.isArray(record.messages)) {
      throw new Error("session_unavailable");
    }
    if (!record.kind && !record.automationOrigin) return record;
  } finally {
    await file.close();
  }
}

export function createSessionHistorySource(sessionsDir: string) {
  const directory = resolve(sessionsDir);
  return {
    directory,
    candidates: (query: string, signal?: AbortSignal) => findSessionCandidates(directory, query, signal),
    read: (id: string, signal?: AbortSignal) => readRecord(directory, id, signal),
  };
}

export type SessionHistorySource = ReturnType<typeof createSessionHistorySource>;

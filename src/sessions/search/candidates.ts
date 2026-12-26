import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { assertValidSessionId } from "../record/rules.js";

const SCAN_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CANDIDATES = 16_384;
const STAT_BATCH = 32;

// Both compact and pretty-printed session records serialize message text on
// one line. Escape JSON first, then quote the result for ripgrep's regex engine.
function contentPattern(query: string): string {
  const serialized = JSON.stringify(query).slice(1, -1);
  const literal = serialized.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  return '"content"[ \\t]*:[ \\t]*".*' + literal;
}

async function scanFileNames(dir: string, query: string, signal: AbortSignal): Promise<Buffer> {
  // Keep the platform-specific optional binary out of ordinary startup.
  const { rgPath } = await import("@vscode/ripgrep");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(rgPath, [
      "--no-config", "--no-ignore", "--no-follow", "--no-mmap", "--max-depth", "1",
      "--glob", "*.json", "--glob", "!.*", "--threads", "4", "--ignore-case",
      "--files-with-matches", "--null", "--path-separator", "/", "--file", "-", "--", ".",
    ], { cwd: dir, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.once("error", reject);
    child.stdin.once("error", reject);
    child.stdout.once("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) return child.kill("SIGKILL");
      chunks.push(chunk);
    });
    child.once("close", code => {
      if (bytes > MAX_OUTPUT_BYTES || (code !== 0 && code !== 1)) {
        return reject(new Error("session_search_incomplete"));
      }
      resolve(Buffer.concat(chunks));
    });
    // Keep the user's search text out of the process list.
    child.stdin.end(contentPattern(query) + "\n");
  });
}

async function regularCandidate(dir: string, path: string) {
  const name = path.replace(/^\.\//, "");
  if (!name.endsWith(".json") || name.startsWith(".")) return;
  const id = name.slice(0, -5);
  try {
    assertValidSessionId(id);
    const file = await lstat(join(dir, name));
    if (file.isFile()) return { id, mtime: file.mtimeMs };
  } catch {
    // A candidate can disappear between discovery and the metadata read.
    return;
  }
}

/** Candidates are hints only. The caller must check access, visibility and
 * the decoded message text before returning any result. */
export async function findSessionCandidates(
  sessionsDir: string, query: string, signal?: AbortSignal,
): Promise<{ ids: string[]; incomplete: boolean }> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(SCAN_TIMEOUT_MS);
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const unavailable = { ids: [], incomplete: true };
  if (!query.trim()) return unavailable;
  try {
    if (!(await lstat(sessionsDir)).isDirectory()) return unavailable;
    const raw = await scanFileNames(sessionsDir, query, lifetime);
    if (!isUtf8(raw)) return unavailable;
    const paths = raw.toString().split("\0", MAX_CANDIDATES + 1).filter(Boolean);
    const matches = [];
    for (let offset = 0; offset < Math.min(paths.length, MAX_CANDIDATES); offset += STAT_BATCH) {
      lifetime.throwIfAborted();
      const batch = paths.slice(offset, offset + STAT_BATCH);
      const files = await Promise.all(batch.map(path => regularCandidate(sessionsDir, path)));
      for (const file of files) if (file) matches.push(file);
    }
    lifetime.throwIfAborted();
    matches.sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id));
    return { ids: matches.map(file => file.id), incomplete: matches.length !== paths.length };
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}

import { lstat, open, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { withFileLock } from "../../runtime/adapters/long-term-memory/file-lock.js";
import { relativeName } from "../../runtime/command-sandbox/bridge/changes.js";
import { digest } from "../../runtime/command-sandbox/review/contracts.js";
import { workspaceLimits } from "../../runtime/command-sandbox/workspace/contracts.js";
import { ensurePrivateRuntimeDirectory } from "../../runtime/local-host/private-directory.js";
import { withSandboxFileBytes } from "./conversation-sandbox-file-handle.js";

const maximumCopies = 24, lifetime = 24 * 60 * 60_000;
const copyId = /^([a-f0-9]{64})-([a-f0-9]{64})$/u;
const unavailable = () => new Error("sandbox_reveal_unavailable");
const version = (name: string, sha: string) => digest(JSON.stringify([name, sha]));

function displayName(relativePath: string) {
  if (!relativeName(relativePath)) throw unavailable();
  const name = posix.basename(relativePath);
  if (Buffer.byteLength(name) > 180 || /\p{Cf}/u.test(name)) return "session-file.txt";
  // File managers interpret some names as folder metadata or shortcuts even
  // without opening them. Materialize those as plain text with unchanged bytes.
  if (name.startsWith(".") || /^desktop\.ini$/iu.test(name) || /\.(?:scf|url|lnk|desktop|webloc|library-ms|search-ms|\{[^}]*\})$/iu.test(name))
    return (name.startsWith(".") ? "session" : "") + name + ".txt";
  return name;
}

async function withCopy<T>(path: string, expected: string, action: (assertCurrent: () => void) => Promise<T>) {
  return withSandboxFileBytes(path, sha => version(basename(path), sha) === expected, action);
}

/** Remove only an unchanged export with its original name and contents.
 * A user-edited file, a link, or another file added in Finder is left alone. */
async function removeCopy(directory: string, expected: string): Promise<boolean> {
  try {
    if (await realpath(directory) !== directory) return false;
    const names = await readdir(directory);
    if (names.length === 1) {
      const path = join(directory, names[0]);
      await withCopy(path, expected, async check => { check(); await unlink(path); });
    }
    await rmdir(directory);
    return true;
  } catch { return false; }
}

/** The only disk materialization of a temporary row happens on an activated
 * reveal. Its folder contains just this file, outside the review store. */
export async function revealTemporarySandboxCopy(scope: string, relativePath: string, bytes: Buffer,
  assertCurrent: () => Promise<void>, launch: (path: string) => Promise<void>, temporaryDirectory = tmpdir()) {
  if (bytes.length > workspaceLimits.fileBytes) throw unavailable();
  const name = displayName(relativePath), expected = version(name, digest(bytes));
  const root = join(await realpath(temporaryDirectory), "ABot-session-files-" + digest(homedir()).slice(0, 16));
  await ensurePrivateRuntimeDirectory(root);
  if (await realpath(root) !== root) throw unavailable();
  const id = digest(scope) + "-" + expected, directory = join(root, id), path = join(directory, name);
  await withFileLock(join(root, ".lock"), async () => {
    await assertCurrent();
    const entries = (await readdir(root, {withFileTypes: true})).filter(e => copyId.test(e.name));
    const existing = entries.some(e => e.name === id);
    const others = await Promise.all(entries.filter(e => e.isDirectory() && e.name !== id).map(async e => ({
      directory: join(root, e.name), expected: e.name.slice(65), created: (await lstat(join(root, e.name))).mtimeMs,
    })));
    let used = entries.length;
    for (const other of others.sort((a,b) => a.created - b.created)) {
      if (Date.now() - other.created < lifetime && (existing || used < maximumCopies)) break;
      if (await removeCopy(other.directory, other.expected)) --used;
    }
    if (!existing && used >= maximumCopies) throw unavailable();
    await ensurePrivateRuntimeDirectory(directory);
    if (await realpath(directory) !== directory) throw unavailable();
    const contents = await readdir(directory);
    if (contents.length && (contents.length !== 1 || contents[0] !== name)) throw unavailable();
    let created = false;
    try {
      if (!contents.length) {
        const fd = await open(path, "wx", 0o600);
        created = true;
        try { await fd.writeFile(bytes); } finally { await fd.close(); }
      }
      await withCopy(path, expected, async check => {
        await assertCurrent();
        check();
        await launch(path);
      });
    } catch (error) {
      if (created) await removeCopy(directory, expected);
      throw error;
    }
  }, {waitMs: 10_000});
}

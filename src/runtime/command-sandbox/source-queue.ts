import { createHash } from "node:crypto";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { SandboxCommandProcess } from "../../plugin-contract/command-sandbox.js";
import { acquireFileLock } from "../adapters/long-term-memory/file-lock/acquisition.js";
import { ensurePrivateRuntimeDirectory } from "../local-host/private-directory.js";
import { assertHostDirectory } from "./host/ownership.js";
import { hostHome } from "./host/process.js";
import type { SandboxProjectIdentity } from "./request-authority.js";

type Source = { project?: SandboxProjectIdentity; stateDir: string; sessionId?: string };
type Launch = () => Promise<SandboxCommandProcess>;
type Release = () => Promise<void>;

// A catalog project and agent_work can identify the very same directory. Neither
// the logical project ID, request, session nor a command's cwd distinguishes them.
function folderLock(project: SandboxProjectIdentity) {
  const digest = createHash("sha256").update(JSON.stringify(["project", project.device, project.inode])).digest("hex");
  return join(hostHome(), ".command-source-" + digest);
}

/** A user confirmation may go stale while a command runs. Let the UI ask for a fresh preview instead of queueing it. */
export async function tryClaimRestoreFolder(source: SandboxProjectIdentity): Promise<Release | undefined> {
  const path = folderLock(source);
  if (queues.has(path)) return;
  await assertHostDirectory(hostHome(), true);
  return tryClaim(path);
}

function sourceLock(source: Source) {
  const {project, sessionId, stateDir} = source;
  if (project) return folderLock(project);
  if (!sessionId) return;
  const key = ["private", sessionId];
  const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return join(stateDir, ".command-source-" + digest);
}

// Keep waiters in admission order within a Runtime. Only the head competes
// for the host lease, which also excludes other Runtime processes.
const queues = new Map<string, Set<() => void>>();

function enqueue(path: string, signal: AbortSignal) {
  const queue = queues.get(path);
  if (!queue) {
    queues.set(path, new Set());
    return;
  }
  return new Promise<void>((resolve, reject) => {
    const enter = () => {
      signal.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      queue.delete(enter);
      reject(signal.reason);
    };
    queue.add(enter);
    signal.addEventListener("abort", abort, {once: true});
  });
}

function advance(path: string) {
  const queue = queues.get(path)!;
  const next = queue.values().next().value;
  if (!next) queues.delete(path);
  else {
    queue.delete(next);
    next();
  }
}

async function tryClaim(path: string): Promise<Release | undefined> {
  try {
    return await acquireFileLock(path, {waitMs: 0});
  } catch (error) {
    if (error instanceof Error && error.message === "long_term_memory_store_lock_timeout") return;
    throw error;
  }
}

// The bridge destroys its output streams on interruption. A plain pipe
// would never end the consumer's stream on a close without an end event.
function forward(input: Readable, output: PassThrough) {
  if (input.closed) return output.end();
  input.once("close", () => output.end());
  input.pipe(output);
}

// A waiting exec must be able to yield its process handle. Otherwise a batch
// could block the very wait/cancel calls needed to stop a long-running owner.
function pendingProcess(start: Launch, stop: () => void, timeout: AbortSignal): SandboxCommandProcess {
  const stdout = new PassThrough(), stderr = new PassThrough();
  let child: SandboxCommandProcess | undefined;
  const startup = start();
  const completion = startup.then(process => {
    child = process;
    forward(process.stdout, stdout);
    forward(process.stderr, stderr);
    return process.completion;
  }).catch((error: unknown) => {
    stdout.destroy();
    stderr.destroy();
    if (!child && timeout.aborted) return {exitCode: null, timedOut: true as const};
    throw error;
  });
  const dispatchReady = startup.then(() => true, () => false);
  return {stdout, stderr, dispatchReady, completion, cancel() {stop(); child?.cancel();}};
}

export async function startInSourceQueue(source: Source, signal: AbortSignal, timeout: AbortSignal,
  stop: () => void, launch: Launch): Promise<SandboxCommandProcess> {
  signal.throwIfAborted();
  const path = sourceLock(source);
  if (!path) return launch();
  const waiting = enqueue(path, signal);

  async function claim(key: string) {
    signal.throwIfAborted();
    if (source.project) await assertHostDirectory(hostHome(), true);
    else await ensurePrivateRuntimeDirectory(source.stateDir);
    signal.throwIfAborted();
    return tryClaim(key);
  }

  async function acquireAndLaunch(key: string, lease: Release | undefined): Promise<SandboxCommandProcess> {
    async function release() {
      try { await lease?.(); }
      finally { advance(key); }
    }
    try {
      while (!lease) {
        await delay(100, undefined, {signal});
        signal.throwIfAborted();
        lease = await tryClaim(key);
      }
      signal.throwIfAborted();
      const child = await launch();
      return {...child, completion: child.completion.finally(release)};
    } catch (error) {
      await release();
      throw error;
    }
  }

  async function begin(key: string) {
    let lease: Release | undefined;
    try { lease = await claim(key); }
    catch (error) {
      advance(key);
      throw error;
    }
    if (lease || waiting) return acquireAndLaunch(key, lease);
    return pendingProcess(() => acquireAndLaunch(key, undefined), stop, timeout);
  }

  if (!waiting) return begin(path);
  return pendingProcess(() => waiting.then(() => begin(path)), stop, timeout);
}

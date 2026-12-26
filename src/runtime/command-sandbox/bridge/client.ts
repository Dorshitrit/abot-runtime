import { openGuestTransport, type GuestLauncher, type GuestTransport } from "./transport.js";
import { PassThrough } from "node:stream";
import { dirname } from "node:path";
import { changeLimits, relativeName, type DirectoryChanges, type GuestChange } from "./changes.js";
import { protectedWorkspaceText } from "../workspace/policy.js";
import { workspaceLimits } from "../workspace/contracts.js";
import { readExportExclusions } from "../workspace/exclusions.js";
import { readFrames, decodeData, type Frame } from "./frames.js";
import { sendGuestInput, type PreparedWorkspace, type PreparedNpm } from "./input.js";
import type { ChildWithChanges, IsolatedExecution } from "./linux-command.js";

export type ManagedGuestInvocation = GuestLauncher | { transport: GuestTransport };

function readMutationEvidence(frame: Frame, after: string | null, request: IsolatedExecution, workspace: PreparedWorkspace) {
  if (frame.removed === undefined && frame.renamedFrom === undefined) return {};
  if (!request.trackProjectMutations) throw new Error("sandbox_bridge_mutation_invalid");
  if (frame.removed === true && after === null && frame.executable === false && frame.renamedFrom === undefined)
    return {removed: true as const};
  const source = frame.renamedFrom;
  if (frame.removed === undefined && after !== null && relativeName(source) && source !== frame.path && workspace.baseline.files.has(source))
    return {renamedFrom: source};
  throw new Error("sandbox_bridge_mutation_invalid");
}

function verifyRenameSources(changes: readonly GuestChange[]) {
  const deletions = new Set(changes.filter(change => change.after === null && !change.removed && !change.executable).map(change => change.path));
  for (const change of changes) {
    if (change.renamedFrom && !deletions.delete(change.renamedFrom)) throw new Error("sandbox_bridge_rename_invalid");
  }
}

function readDirectoryChanges(value: unknown, request: IsolatedExecution, workspace: PreparedWorkspace, changes: GuestChange[]) {
  if (value === undefined) return;
  const {created, removed} = (value ?? {}) as Partial<DirectoryChanges>;
  if (!request.trackProjectMutations || !Array.isArray(created) || !Array.isArray(removed) ||
      created.length + removed.length > changeLimits.count) throw new Error("sandbox_bridge_directories_invalid");
  const paths = new Set([...created, ...removed]);
  const deleted = new Set(removed);
  if (paths.size !== created.length + removed.length) throw new Error("sandbox_bridge_directories_invalid");
  for (const path of paths) {
    if (!relativeName(path) || workspace.baseline.files.has(path) ||
        workspace.baseline.directories.has(path) !== deleted.has(path)) throw new Error("sandbox_bridge_directories_invalid");
  }
  for (const change of changes) {
    if (paths.has(change.path) || workspace.baseline.directories.has(change.path)) throw new Error("sandbox_bridge_type_conflict");
    if (change.after !== null) paths.add(change.path);
  }
  // An output leaf cannot sit below a file, a removed directory or another empty leaf.
  for (const path of paths) {
    if (deleted.has(path)) continue;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const parent = path.slice(0, i);
      if (paths.has(parent) || workspace.baseline.files.has(parent)) throw new Error("sandbox_bridge_type_conflict");
    }
  }
  return {created, removed};
}

/** Only the trusted guest entry owns protocol stdout. The untrusted shell receives independent pipes. */
export function runManagedGuest(
  invocation: ManagedGuestInvocation, workspace: PreparedWorkspace, npm: PreparedNpm | undefined, request: IsolatedExecution,
): ChildWithChanges {
  request.signal.throwIfAborted();
  // Windows can retain a launcher's cwd briefly after wsl.exe closes. The guest has its own cwd.
  const child = "transport" in invocation ? invocation.transport : openGuestTransport(invocation,
    dirname(process.platform === "win32" ? invocation.file : workspace.directory));
  const stdout = new PassThrough(), stderr = new PassThrough();
  const interrupted = new AbortController();
  const cancel = () => {
    if (interrupted.signal.aborted) return;
    interrupted.abort();
    // EOF revokes the guest lease even if its host-side launcher exits first.
    child.cancel();
    stdout.destroy();
    stderr.destroy();
  };
  request.signal.addEventListener("abort", cancel, {once: true});
  async function receive() {
    const changes: GuestChange[] = [], paths = new Set<string>();
    let result: Omit<Awaited<ChildWithChanges["completion"]>, "changes"> | undefined;
    let diffBytes = 0;
    for await (const frame of readFrames(child.stdout, 160 * 1024 * 1024)) {
      request.signal.throwIfAborted();
      if (result) throw new Error("sandbox_bridge_after_result");
      if (frame.type === "stderr" || frame.type === "stdout") {
        const pipe = frame.type === "stderr" ? stderr : stdout;
        const data = decodeData(frame.data, 32 * 1024);
        await new Promise<void>((resolve, reject) => {
          const stop = () => reject(new Error("sandbox_bridge_cancelled"));
          interrupted.signal.addEventListener("abort", stop, {once: true});
          if (interrupted.signal.aborted) { stop(); return; }
          pipe.write(data, error => {
            interrupted.signal.removeEventListener("abort", stop);
            if (error) reject(error); else resolve();
          });
        });
      } else if (frame.type === "change") {
        if (!relativeName(frame.path) || paths.has(frame.path) || changes.length >= changeLimits.count ||
            typeof frame.executable !== "boolean") throw new Error("sandbox_bridge_changes_invalid");
        paths.add(frame.path);
        const data = frame.data === null ? null : decodeData(frame.data, workspaceLimits.fileBytes);
        if (data === null && !workspace.baseline.files.has(frame.path)) throw new Error("sandbox_bridge_delete_invalid");
        diffBytes += data?.length ?? 0;
        if (diffBytes > changeLimits.bytes) throw new Error("sandbox_diff_limit");
        const after = data === null ? null : new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(data);
        if (after !== null && (after.includes("\0") || protectedWorkspaceText(after))) throw new Error("sandbox_diff_protected_change");
        changes.push({path: frame.path, after, executable: frame.executable, ...readMutationEvidence(frame, after, request, workspace)});
      } else if (frame.type === "done") {
        if ((frame.exitCode !== null && (!Number.isSafeInteger(frame.exitCode) || Number(frame.exitCode) < 0 || Number(frame.exitCode) > 255)) ||
            typeof frame.timedOut !== "boolean" || !Number.isSafeInteger(frame.omitted) ||
            Number(frame.omitted) < 0 || Number(frame.omitted) > workspaceLimits.entries) throw new Error("sandbox_bridge_result_invalid");
        const directories = readDirectoryChanges(frame.directories, request, workspace, changes);
        const omitted = Number(frame.omitted);
        const exclusions = readExportExclusions(frame.exclusions, omitted);
        result = {exitCode: frame.exitCode as number | null, ...(frame.timedOut ? {timedOut: true} : {}),
          omitted, ...(exclusions ? {exclusions} : {}), ...(directories ? {directories} : {})};
      } else throw new Error("sandbox_bridge_unknown_frame");
    }
    if (!result) throw new Error("sandbox_bridge_no_result");
    verifyRenameSources(changes);
    return {...result, changes};
  }
  const guard = <T>(promise: Promise<T>) => promise.catch((error: unknown) => {cancel(); throw error;});
  const completion = Promise.allSettled([guard(child.closed), guard(receive()),
    guard(sendGuestInput(child.stdin, workspace, npm, request))] as const).then(([exit, output, input]) => {
    request.signal.throwIfAborted();
    if (exit.status !== "fulfilled" || exit.value !== 0 || input.status !== "fulfilled" || output.status !== "fulfilled")
      throw new Error("sandbox_guest_execution_failed");
    return output.value;
  }).finally(() => {
    request.signal.removeEventListener("abort", cancel); stdout.end(); stderr.end(); child.stdin.destroy();
  });
  return {stdout, stderr, completion, cancel};
}

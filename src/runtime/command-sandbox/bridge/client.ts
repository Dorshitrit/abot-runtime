import { openGuestTransport, type GuestLauncher, type GuestTransport } from "./transport.js";
import { PassThrough } from "node:stream";
import { dirname } from "node:path";
import { changeLimits, relativeName, type GuestChange } from "./changes.js";
import { protectedWorkspaceText } from "../workspace/policy.js";
import { workspaceLimits } from "../workspace/contracts.js";
import { readFrames, decodeData } from "./frames.js";
import { sendGuestInput, type PreparedWorkspace, type PreparedNpm } from "./input.js";
import type { ChildWithChanges, IsolatedExecution } from "./linux-command.js";

export type ManagedGuestInvocation = GuestLauncher | { transport: GuestTransport };

/** Only the trusted guest entry owns protocol stdout. The untrusted shell receives independent pipes. */
export function runManagedGuest(
  invocation: ManagedGuestInvocation, workspace: PreparedWorkspace, npm: PreparedNpm | undefined, request: IsolatedExecution,
): ChildWithChanges {
  request.signal.throwIfAborted();
  const child = "transport" in invocation ? invocation.transport : openGuestTransport(invocation, dirname(workspace.directory));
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
    let result: { exitCode: number | null; timedOut?: true; omitted: number } | undefined;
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
        changes.push({path: frame.path, after, executable: frame.executable});
      } else if (frame.type === "done") {
        if ((frame.exitCode !== null && (!Number.isSafeInteger(frame.exitCode) || Number(frame.exitCode) < 0 || Number(frame.exitCode) > 255)) ||
            typeof frame.timedOut !== "boolean" || !Number.isSafeInteger(frame.omitted) ||
            Number(frame.omitted) < 0 || Number(frame.omitted) > workspaceLimits.entries) throw new Error("sandbox_bridge_result_invalid");
        result = {exitCode: frame.exitCode as number | null, ...(frame.timedOut ? {timedOut: true} : {}), omitted: Number(frame.omitted)};
      } else throw new Error("sandbox_bridge_unknown_frame");
    }
    if (!result) throw new Error("sandbox_bridge_no_result");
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

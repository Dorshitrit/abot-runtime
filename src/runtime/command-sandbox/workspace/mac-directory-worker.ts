import { spawn } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { isAbsolute } from "node:path";
import { authorityEnvironment, AUTHORITY_MESSAGE_LIMIT, AUTHORITY_TASK_TIMEOUT_MS,
  decodeAuthorityResult, encodeAuthorityRequest } from "../../../shared/directory-authority/protocol.js";
import { capturedIdentity, sameDirectoryIdentity, type WorkspaceIdentity } from "./contracts.js";

/** Serialized into a dedicated process. Its only operation is the trusted read-only task supplied by the host. */
function serve<Input, Result>(task: (input: Input) => Promise<Result>, limit: number,
  identityOf: (stat: BigIntStats) => WorkspaceIdentity,
  sameDirectory: (a: WorkspaceIdentity, b: WorkspaceIdentity) => boolean) {
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  let busy = false;
  process.on("disconnect", () => process.exit(0));
  process.on("message", async (frame: unknown) => {
    if (busy || typeof frame !== "string" || Buffer.byteLength(frame) > limit) process.exit(1);
    busy = true;
    let response: string;
    try {
      const request = JSON.parse(frame) as { directoryPath: string; identity: WorkspaceIdentity; input: Input };
      if (!path.isAbsolute(request.directoryPath)) throw new Error("sandbox_workspace_paths");
      const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY } = fs.constants;
      const directory = fs.openSync(request.directoryPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      try {
        function verify(stat: BigIntStats) {
          if (!stat.isDirectory() || !sameDirectory(identityOf(stat), request.identity))
            throw new Error("sandbox_workspace_changed");
        }
        verify(fs.fstatSync(directory, { bigint: true }));
        process.chdir(request.directoryPath);
        verify(fs.statSync(".", { bigint: true }));
        const result = await task(request.input);
        verify(fs.statSync(".", { bigint: true }));
        verify(fs.fstatSync(directory, { bigint: true }));
        response = JSON.stringify({ ok: true, result });
        if (Buffer.byteLength(response) > limit) throw new Error("directory_authority_result_too_large");
      } finally {
        fs.closeSync(directory);
        process.chdir("/");
      }
    } catch (error) {
      const message = error instanceof Error && /^(?:sandbox_workspace|directory_authority)_[a-z_]+$/u.test(error.message)
        ? error.message : "sandbox_workspace_directory_unavailable";
      response = JSON.stringify({ ok: false, error: { code: message, message } });
    }
    busy = false;
    process.send!(response, (error: Error | null) => { if (error) process.exit(1); });
  });
}

/** Stage-private, sequential reader. Only the child changes cwd; no file data or authorization survives a reply. */
export function createMacDirectoryWorker<Input, Result>(task: (input: Input) => Promise<Result>, signal: AbortSignal) {
  signal.throwIfAborted();
  // esbuild's development loader annotates nested function names. Bundled production functions need no shim.
  const symbols = "const __name=(target,value)=>Object.defineProperty(target,'name',{value,configurable:true});";
  const script = symbols + "(" + serve.toString() + ")((" + task.toString() + ")," + AUTHORITY_MESSAGE_LIMIT +
    ",(" + capturedIdentity.toString() + "),(" + sameDirectoryIdentity.toString() + "));";
  const child = spawn(process.execPath, ["--input-type=commonjs", "-e", script], {
    cwd: "/", env: authorityEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
  });
  let pending: { resolve: (value: Result) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | undefined;
  let stopped = false;
  function stop(error: Error) {
    if (stopped) return;
    stopped = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      pending = undefined;
    }
    child.kill("SIGKILL");
  }
  const onAbort = () => stop(new Error("sandbox_workspace_aborted"));
  child.once("error", stop);
  const closed = new Promise<void>(resolve => child.once("close", () => {
    stop(new Error("sandbox_workspace_directory_unavailable"));
    signal.removeEventListener("abort", onAbort);
    resolve();
  }));
  child.on("message", message => {
    if (!pending || typeof message !== "string" || Buffer.byteLength(message) > AUTHORITY_MESSAGE_LIMIT) {
      stop(new Error("directory_authority_protocol_error"));
      return;
    }
    try {
      const result = decodeAuthorityResult<Result>(message);
      clearTimeout(pending.timer);
      pending.resolve(result);
      pending = undefined;
    } catch (error) { stop(error instanceof Error ? error : new Error("directory_authority_protocol_error")); }
  });
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  return {
    async run(directoryPath: string, identity: WorkspaceIdentity, input: Input): Promise<Result> {
      signal.throwIfAborted();
      if (stopped || pending || !isAbsolute(directoryPath)) throw new Error("sandbox_workspace_directory_unavailable");
      const frame = encodeAuthorityRequest({ directoryPath, identity, input });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => stop(new Error("directory_authority_timeout")), AUTHORITY_TASK_TIMEOUT_MS);
        timer.unref();
        pending = { resolve, reject, timer };
        try { child.send(frame, error => { if (error) stop(error); }); }
        catch (error) { stop(error instanceof Error ? error : new Error("sandbox_workspace_directory_unavailable")); }
      });
    },
    async close() {
      stop(new Error("sandbox_workspace_directory_unavailable"));
      await closed;
    },
  };
}

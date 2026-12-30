import { createReadStream } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Writable } from "node:stream";
import type { prepareSandboxNpmDependencies } from "../npm/prepare.js";
import type { stageSandboxWorkspace } from "../workspace/stage.js";
import { writeFrame } from "./frames.js";
import type { IsolatedExecution } from "./linux-command.js";

type ProjectStage = Awaited<ReturnType<typeof stageSandboxWorkspace>>;
export type PreparedWorkspace = Pick<ProjectStage, "directory"> & {
  baseline: { directories: ReadonlyMap<string, unknown>; files: ReadonlyMap<string, {text: string; mode: number}> };
};
export type PreparedNpm = Awaited<ReturnType<typeof prepareSandboxNpmDependencies>>;

export async function sendGuestInput(
  output: Writable, workspace: PreparedWorkspace, npm: PreparedNpm | undefined, request: IsolatedExecution,
): Promise<void> {
  // Older guests must reject input-bearing commands instead of running them with EOF.
  const input = request.stdin === undefined ? {version: 1} : {version: 2, stdin: request.stdin};
  await writeFrame(output, { type: "start", ...input, command: request.command,
    cwd: request.relativeCwd, timeoutMs: request.timeoutMs, ...(request.trackProjectMutations ? {trackProjectMutations: true} : {}) });
  for (const path of workspace.baseline.directories.keys()) {
    request.signal.throwIfAborted();
    if (path) await writeFrame(output, {type: "directory", path});
  }
  for (const [path, file] of workspace.baseline.files) {
    request.signal.throwIfAborted();
    await writeFrame(output, {type: "file", path, executable: Boolean(file.mode & 0o111),
      data: Buffer.from(file.text).toString("base64")});
  }
  if (npm) {
    for (const file of [npm.manifestPath, npm.lockfilePath]) {
      await writeFrame(output, {type: "npm-input", name: basename(file)});
      const bytes = await readFile(file, {signal: request.signal});
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024)
        await writeFrame(output, {type: "bytes", data: bytes.subarray(offset, offset + 64 * 1024).toString("base64")});
      await writeFrame(output, {type: "end-file"});
    }
    for (const name of await readdir(npm.tarballsDirectory)) {
      await writeFrame(output, {type: "npm-input", name});
      for await (const data of createReadStream(join(npm.tarballsDirectory, name), {signal: request.signal}))
        await writeFrame(output, {type: "bytes", data: Buffer.from(data).toString("base64")});
      await writeFrame(output, {type: "end-file"});
    }
  }
  await writeFrame(output, {type: "run"});
  // Keep stdin open as a lease. Cancellation, EOF and loss of the host all revoke it.
}

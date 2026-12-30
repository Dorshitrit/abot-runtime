import { mkdir, open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { NPM_TARBALLS_DIRECTORY } from "../npm/acquisition-plan.js";
import { isSandboxStdin } from "../standard-input.js";
import { workspaceLimits } from "../workspace/contracts.js";
import { fingerprint, relativeName, type InputFingerprint } from "./changes.js";
import { decodeData, type Frame } from "./frames.js";

function parseInput(frame: Frame) {
  if (frame.version === 1 && !Object.hasOwn(frame, "stdin")) return {};
  if (frame.version === 2 && isSandboxStdin(frame.stdin)) return {stdin: frame.stdin};
  throw new Error("sandbox_bridge_header_invalid");
}

export function parseStart(frame: Frame | undefined) {
  if (!frame || frame.type !== "start" || typeof frame.command !== "string" ||
      !frame.command.trim() || frame.command.includes("\0") || Buffer.byteLength(frame.command) > 128 * 1024 ||
      typeof frame.timeoutMs !== "number" || !Number.isSafeInteger(frame.timeoutMs) ||
      frame.timeoutMs < 1 || frame.timeoutMs > 3_600_000 || frame.cwd !== "." && !relativeName(frame.cwd))
    throw new Error("sandbox_bridge_header_invalid");
  return {...parseInput(frame), command: frame.command, relativeCwd: frame.cwd as string, timeoutMs: frame.timeoutMs,
    ...(frame.trackProjectMutations === true ? {trackProjectMutations: true} : {})};
}

export async function receiveGuestInputs(frames: AsyncIterator<Frame>, workspace: string, npm: string, signal: AbortSignal) {
  const files = new Map<string, InputFingerprint>();
  const directories = new Set<string>();
  let entries = 0, bytes = 0, npmBytes = 0, npmFileBytes = 0, npmFiles = 0;
  let npmFile: FileHandle | undefined;
  const npmNames = new Set<string>();
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await frames.next();
      if (next.done) throw new Error("sandbox_bridge_input_lost");
      const frame = next.value;
      if (npmFile) {
        if (frame.type === "end-file") { await npmFile.close(); npmFile = undefined; continue; }
        if (frame.type !== "bytes") throw new Error("sandbox_bridge_input_order");
        const data = decodeData(frame.data, 64 * 1024);
        npmBytes += data.length; npmFileBytes += data.length;
        if (npmBytes > 264 * 1024 * 1024 || npmFileBytes > 32 * 1024 * 1024) throw new Error("sandbox_bridge_npm_limit");
        await npmFile.writeFile(data);
        continue;
      }
      if (frame.type === "run") {
        if (npmFiles && (!npmNames.has("package.json") || !npmNames.has("package-lock.json")))
          throw new Error("sandbox_bridge_npm_inputs");
        return {files, directories, npmDirectory: npmFiles ? npm : undefined};
      }
      if (frame.type === "npm-input" && typeof frame.name === "string") {
        const name = frame.name;
        const manifest = name === "package.json" || name === "package-lock.json";
        if ((!manifest && !/^[a-f0-9]{128}\.tgz$/u.test(name)) || npmNames.has(name) || ++npmFiles > 1502)
          throw new Error("sandbox_bridge_npm_inputs");
        npmNames.add(name);
        if (npmFiles === 1) {
          await mkdir(npm, {mode: 0o700});
          await mkdir(join(npm, NPM_TARBALLS_DIRECTORY), {mode: 0o700});
        }
        npmFile = await open(join(manifest ? npm : join(npm, NPM_TARBALLS_DIRECTORY), name), "wx", 0o600);
        npmFileBytes = 0;
        continue;
      }
      if (++entries > workspaceLimits.entries || !relativeName(frame.path)) throw new Error("sandbox_bridge_path");
      if (frame.type === "directory") {
        await mkdir(join(workspace, frame.path), {mode: 0o700});
        directories.add(frame.path);
        continue;
      }
      if (frame.type !== "file" || typeof frame.executable !== "boolean" || files.size >= workspaceLimits.files)
        throw new Error("sandbox_bridge_input_invalid");
      const data = decodeData(frame.data, workspaceLimits.fileBytes);
      bytes += data.length;
      if (bytes > workspaceLimits.totalBytes) throw new Error("sandbox_bridge_workspace_limit");
      await writeFile(join(workspace, frame.path), data, {flag: "wx", mode: frame.executable ? 0o700 : 0o600});
      files.set(frame.path, {sha256: fingerprint(data), executable: frame.executable});
    }
  } finally { await npmFile?.close(); }
}

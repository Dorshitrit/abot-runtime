import { lstat, rename } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxCommandProcess, SandboxExclusion } from "../../../plugin-contract/command-sandbox.js";
import { startLinuxSandbox, verifyLinuxSandboxScratch } from "../linux/index.js";
import { collectGuestChanges, installedModulesStamp, type DirectoryChanges, type GuestChange, type InputFingerprint } from "./changes.js";
import { trackGuestProjectFiles } from "./project-file-tracking.js";

export async function linuxScratch(): Promise<string> {
  const uid = process.getuid?.();
  if (process.platform !== "linux" || !uid) throw new Error("sandbox_linux_user_required");
  const parent = "/run/abot-sandbox/" + uid;
  await verifyLinuxSandboxScratch(parent);
  return parent;
}

export type IsolatedExecution = {
  command: string; stdin?: string; relativeCwd: string; timeoutMs: number; signal: AbortSignal; trackProjectMutations?: boolean;
};
export type ChildWithChanges = Omit<SandboxCommandProcess, "completion"> & {
  completion: Promise<{exitCode: number | null; timedOut?: true; changes: GuestChange[]; omitted: number;
    exclusions?: SandboxExclusion[]; directories?: DirectoryChanges}>;
};

export async function runLinuxCopy(
  directory: string, baseline: ReadonlyMap<string, InputFingerprint>, npmDirectory: string | undefined,
  request: IsolatedExecution, directories: ReadonlySet<string>,
): Promise<ChildWithChanges> {
  let installedModules: string | undefined;
  if (npmDirectory) {
    const install = await startLinuxSandbox({
      directory: npmDirectory, relativeCwd: ".",
      command: "/usr/bin/npm ci --offline --ignore-scripts --no-audit --no-fund --cache /tmp/npm-cache",
      timeoutMs: request.timeoutMs, signal: request.signal,
    });
    install.stdout.resume();
    install.stderr.resume();
    const result = await install.completion;
    request.signal.throwIfAborted();
    if (result.exitCode !== 0 || result.timedOut) throw new Error("sandbox_npm_offline_install_failed");
    const modules = join(npmDirectory, "node_modules");
    const meta = await lstat(modules).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (meta) {
      if (!meta.isDirectory() || meta.isSymbolicLink()) throw new Error("sandbox_npm_install_output");
      // Move the directory itself. Only the guest ever follows package links inside it.
      await rename(modules, join(directory, "node_modules"));
      installedModules = await installedModulesStamp(directory, request.signal);
    }
  }
  request.signal.throwIfAborted();
  const tracking = request.trackProjectMutations ? await trackGuestProjectFiles(directory, baseline.keys(), request.signal) : undefined;
  const child = await startLinuxSandbox({directory, ...request}).catch(async error => {
    await tracking?.close();
    throw error;
  });
  const completion = child.completion.then(async result => {
    if (request.signal.aborted || result.timedOut || result.exitCode === null)
      return { ...result, changes: [], omitted: 0 };
    const originalDirectories = request.trackProjectMutations ? directories : undefined;
    return { ...result, ...await collectGuestChanges(directory, baseline, request.signal, tracking, originalDirectories, installedModules) };
  }).finally(() => tracking?.close());
  return { ...child, completion };
}

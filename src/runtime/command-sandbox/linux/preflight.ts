import { lstat, readFile, realpath, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { discoverAlternativeSelections } from "./alternatives.js";
import { discoverCoreutilsAliases } from "./coreutils.js";
import { discoverPythonRoots } from "./python.js";
import { verifyLinuxCommandCgroup } from "./cgroup.js";
import { endianness } from "node:os";
import { discoverFileMagic, mountedExecutable, systemDirectoryTree, systemPath, verifyBubblewrapOptions } from "./tools.js";
import { linuxSandboxError, linuxSystemRoots, type LinuxSandboxInput, guestWorkingDirectory } from "./plan.js";
import type { LinuxSandboxArch } from "./seccomp.js";

const tmpfsMagic = 0x01021994n;
export const linuxScratchLimits = { bytes: 512n * 1024n * 1024n, inodes: 32768n };

export function boundedScratch(fs: { type: bigint; blocks: bigint; bsize: bigint; files: bigint }): boolean {
  return fs.type === tmpfsMagic && fs.blocks > 0n && fs.bsize > 0n && fs.blocks * fs.bsize <= linuxScratchLimits.bytes &&
    fs.files > 0n && fs.files <= linuxScratchLimits.inodes;
}

async function privateDirectory(path: string): Promise<void> {
  const [stat, actual] = await Promise.all([lstat(path), realpath(path)]);
  if (path !== actual || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw linuxSandboxError("private_scratch_required");
  }
}

export async function verifyLinuxSandboxScratch(directory: string): Promise<void> {
  if (process.platform !== "linux") throw linuxSandboxError("platform_unsupported");
  await privateDirectory(directory);
  if (!boundedScratch(await statfs(directory, { bigint: true }))) throw linuxSandboxError("scratch_quota_required");
}

export function mountPoints(mountInfo: string): string[] {
  return mountInfo.trim().split("\n").map(line => {
    const path = line.split(" ")[4];
    if (!path?.startsWith("/") || !line.includes(" - ")) throw linuxSandboxError("mount_inventory_unavailable");
    return path.replace(/\\([0-7]{3})/gu, (_, value: string) => String.fromCharCode(parseInt(value, 8)));
  });
}

async function guestRequirements(directory?: string) {
  if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64") ||
      endianness() !== "LE") throw linuxSandboxError("platform_unsupported");
  const arch: LinuxSandboxArch = process.arch;
  const uid = process.getuid?.();
  if (!uid || process.geteuid?.() !== uid || process.getgid?.() !== process.getegid?.()) {
    throw linuxSandboxError("unprivileged_user_required");
  }
  const scratch = "/run/abot-sandbox/" + uid;
  if (directory && !directory.startsWith(scratch + "/")) throw linuxSandboxError("private_scratch_required");
  const roots = linuxSystemRoots(arch);
  try {
    const [mountInfo, status, group] = await Promise.all([
      readFile("/proc/self/mountinfo", "utf8"), readFile("/proc/self/status", "utf8"), verifyLinuxCommandCgroup(uid),
      verifyLinuxSandboxScratch(scratch),
      ...(directory ? [verifyLinuxSandboxScratch(directory), verifyLinuxSandboxScratch(dirname(directory))] : []),
      ...["/usr", "/usr/lib", ...roots.required].map(path => systemPath(path)),
      systemPath("/usr/bin/bwrap", true), systemPath("/usr/bin/bash", true),
    ]);
    for (const field of ["CapPrm", "CapEff", "CapAmb"]) {
      if (!new RegExp("^" + field + ":\\s+0+$", "m").test(status)) throw linuxSandboxError("unprivileged_user_required");
    }
    const paths = [...roots.required];
    for (const path of roots.optional) {
      try {
        await systemDirectoryTree(path);
        paths.push(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const mounts = mountPoints(mountInfo);
    paths.push(...await discoverPythonRoots(arch, mounts));
    paths.push(...await discoverFileMagic(mounts));
    const coreutilsAliases = await discoverCoreutilsAliases();
    const interpreter = roots.libraries + (arch === "x64" ? "/ld-linux-x86-64.so.2" : "/ld-linux-aarch64.so.1");
    await Promise.all(["/usr/bin/env", "/usr/bin/node", "/usr/bin/npm", interpreter].map(path => mountedExecutable(path, paths, coreutilsAliases)));
    if (mounts.some(mount => [...paths, scratch].some(path => mount.startsWith(path + "/")))) {
      throw linuxSandboxError("unexpected_submount");
    }
    const alternativeSelections = await discoverAlternativeSelections(paths, coreutilsAliases);
    return { arch, roots: paths, group, coreutilsAliases, alternativeSelections };
  } catch (error) {
    if ((error as Error).message.startsWith("sandbox_linux_")) throw error;
    throw linuxSandboxError((error as NodeJS.ErrnoException).code === "ENOENT" ? "tools_or_scratch_missing" : "preflight_failed", error);
  }
}


export async function verifyLinuxSandboxReadiness(): Promise<void> {
  await guestRequirements();
  await verifyBubblewrapOptions();
}

export async function linuxPreflight(input: LinuxSandboxInput) {
  guestWorkingDirectory(input.relativeCwd);
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 2147483647 ||
      !input.command || input.command.includes("\0") || !input.directory) throw linuxSandboxError("invalid_request");
  return guestRequirements(input.directory);
}

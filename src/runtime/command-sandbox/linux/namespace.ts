import { constants } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { unifiedMembership, verifyLinuxCommandCgroup } from "./cgroup.js";
import { linuxSandboxError } from "./plan.js";

export function namespaceInit(status: string, pid: number, parent: number): boolean {
  const ids = /^NSpid:\s+([\d\t ]+)$/mu.exec(status)?.[1].trim().split(/\s+/u).map(Number);
  const owner = /^PPid:\s+(\d+)$/mu.exec(status)?.[1];
  return Number(owner) === parent && !!ids && ids.length >= 2 && ids[0] === pid && ids.at(-1) === 1;
}

export async function pinNamespace(pid: number, parent: number, cgroup: string): Promise<FileHandle> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw linuxSandboxError("invalid_receipt");
  // procfs open descriptors refer to the original task even after PID reuse.
  const pin = await open("/proc/" + pid, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const pinned = `/proc/self/fd/${pin.fd}`;
    const [status, membership] = await Promise.all([
      readFile(pinned + "/status", "utf8"), readFile(pinned + "/cgroup", "utf8"),
    ]);
    const uid = process.getuid?.();
    if (!uid || !namespaceInit(status, pid, parent) || unifiedMembership(membership) !== cgroup ||
        await verifyLinuxCommandCgroup(uid) !== cgroup) {
      throw linuxSandboxError("namespace_unconfirmed");
    }
    return pin;
  } catch (error) { await pin.close(); throw error; }
}

export async function waitForNamespaceExit(pin: FileHandle): Promise<void> {
  for (;;) {
    try {
      const status = await readFile(`/proc/self/fd/${pin.fd}/status`, "utf8");
      if (/^State:\s+Z\b/mu.test(status)) return;
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return;
    }
    // Preserve the private work tree while the kernel cannot confirm teardown.
    await delay(100);
  }
}

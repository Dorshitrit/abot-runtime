import { lstat, readFile, statfs } from "node:fs/promises";
import { linuxSandboxError } from "./plan.js";

const root = "/sys/fs/cgroup";
const sharedSlice = "abot-sandbox.slice";
const controls = ["memory.max", "memory.swap.max", "pids.max", "cpu.max"] as const;
type Control = typeof controls[number];

export function unifiedMembership(value: string): string | undefined {
  const entries = value.trimEnd().split("\n").filter(line => line.startsWith("0::"));
  return entries.length === 1 ? entries[0].slice(3) : undefined;
}

export function sharedCgroupAncestors(membership: string): string[] {
  const parts = membership.slice(1).split("/");
  if (!membership.startsWith("/") || parts.some(part => !part || part === "." || part === ".." ||
      /[\u0000-\u001f\u007f]/u.test(part))) throw linuxSandboxError("invalid_cgroup");
  const index = parts.indexOf(sharedSlice);
  if (index < 0 || index === parts.length - 1 || parts.lastIndexOf(sharedSlice) !== index) {
    throw linuxSandboxError("shared_cgroup_required");
  }
  // Caps below the shared slice would multiply with each concurrently running scope.
  return parts.slice(0, index + 1).map((_, end) => "/" + parts.slice(0, end + 1).join("/"));
}

export function cgroupValueBounded(control: Control, raw: string): boolean {
  const value = raw.trim();
  const positive = (v: string | undefined): v is string => !!v && /^[1-9][0-9]{0,19}$/u.test(v);
  if (control === "memory.swap.max") return value === "0";
  if (control === "cpu.max") {
    const [quota, period, extra] = value.split(/\s+/u);
    return !extra && positive(quota) && positive(period) && BigInt(quota) <= BigInt(period);
  }
  return positive(value) && BigInt(value) <= (control === "memory.max" ? 1073741824n : 128n);
}

async function trustedNode(path: string, uid: number, directory: boolean) {
  const stat = await lstat(path);
  if ((directory ? !stat.isDirectory() : !stat.isFile()) ||
      (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022)) throw linuxSandboxError("cgroup_controls_untrusted");
}

export async function verifyLinuxCommandCgroup(uid: number) {
  try {
    if ((await statfs(root, { bigint: true })).type !== 0x63677270n) throw linuxSandboxError("cgroup_v2_required");
    const membership = unifiedMembership(await readFile("/proc/self/cgroup", "utf8"));
    if (!membership) throw linuxSandboxError("cgroup_v2_required");
    const shared = sharedCgroupAncestors(membership);
    await trustedNode(root, uid, true);
    const bounded = new Set<Control>();
    for (const ancestor of shared) {
      await trustedNode(root + ancestor, uid, true);
      for (const control of controls) {
        if (bounded.has(control)) continue;
        const path = root + ancestor + "/" + control;
        try {
          await trustedNode(path, uid, false);
          if (cgroupValueBounded(control, await readFile(path, "utf8"))) bounded.add(control);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    if (bounded.size !== controls.length) throw linuxSandboxError("cgroup_limits_required");
    const members = await readFile(root + membership + "/cgroup.procs", "utf8");
    if (!members.trim().split(/\s+/u).includes(String(process.pid))) throw linuxSandboxError("cgroup_membership_unconfirmed");
    return membership;
  } catch (error) {
    if ((error as Error).message.startsWith("sandbox_linux_")) throw error;
    throw linuxSandboxError("cgroup_unavailable", error);
  }
}

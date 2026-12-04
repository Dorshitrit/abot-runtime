import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { isWslHostRuntime, readSystemHostFacts } from "../../../computer-access/host-observation.js";
import { bootstrapGuest } from "./bootstrap.js";
import { hostEnvironment, runHost } from "./process.js";
import type { ReportPreparation } from "./preparation-progress.js";

const requirements = {
  account: "Run the Runtime as a non-root user to prepare its sandbox.",
  release: "ABot could not read /etc/os-release to identify this distribution.",
  distribution: "Native sandbox setup requires Debian or Ubuntu.",
  apt: "ABot could not find or execute the package manager at /usr/bin/apt-get.",
  policykit: "ABot could not find or execute /usr/bin/pkexec (PolicyKit).",
  systemd: "ABot could not access /run/systemd/system to confirm that systemd is running.",
} as const;

export class LinuxSetupRequirementError extends Error {
  constructor(requirement: keyof typeof requirements) {
    const host = isWslHostRuntime(readSystemHostFacts())
      ? "This Runtime runs inside WSL. Setup targets this Linux distribution."
      : "This Runtime runs on Linux.";
    super(host + " " + requirements[requirement]);
  }
}

export async function prepareNativeLinuxSandbox(identity: string, entry: Buffer, report: ReportPreparation): Promise<void> {
  const uid = process.getuid?.();
  if (!uid) throw new LinuxSetupRequirementError("account");
  const release = await readFile("/etc/os-release", "utf8").catch(() => { throw new LinuxSetupRequirementError("release"); });
  if (!/^ID=(?:ubuntu|debian|"ubuntu"|"debian"|'ubuntu'|'debian')$/m.test(release)) {
    throw new LinuxSetupRequirementError("distribution");
  }
  for (const [path, requirement] of [
    ["/usr/bin/apt-get", "apt"], ["/usr/bin/pkexec", "policykit"], ["/run/systemd/system", "systemd"],
  ] as const) {
    try { await access(path, constants.X_OK); }
    catch { throw new LinuxSetupRequirementError(requirement); }
  }
  report("linux_install");
  await runHost({ file: "/usr/bin/pkexec", args: ["--disable-internal-agent", "/bin/sh", "-s"], env: hostEnvironment() },
    { input: Buffer.from(bootstrapGuest(identity, entry, uid)), timeout: 15 * 60_000, stage: "guest_bootstrap" });
}

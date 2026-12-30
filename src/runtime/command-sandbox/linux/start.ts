import { spawn } from "node:child_process";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SandboxCommandProcess } from "../../../plugin-contract/command-sandbox.js";
import { linuxSandboxArgs, linuxSandboxError, type LinuxSandboxInput } from "./plan.js";
import { disposeLinuxPrivateTree } from "./cleanup.js";
import { linuxPreflight } from "./preflight.js";
import { linuxSeccomp } from "./seccomp.js";
import { superviseLinuxChild } from "./supervise.js";

/** Only accept a host-issued, independently staged, private working copy. */
export async function startLinuxSandbox(input: LinuxSandboxInput): Promise<SandboxCommandProcess> {
  const deadline = Date.now() + input.timeoutMs;
  const { arch, roots, group, coreutilsAliases, alternativeSelections } = await linuxPreflight(input);
  const checkTime = () => {
    if (input.signal?.aborted) throw linuxSandboxError("cancelled");
    if (Date.now() >= deadline) throw linuxSandboxError("timeout");
  };
  checkTime();
  // A separate directory on the same inode- and byte-bounded tmpfs gives
  // /tmp the same aggregate disk budget as /work without exporting it.
  const temp = await mkdtemp(join(dirname(input.directory), ".sandbox-tmp-"));
  const clean = () => disposeLinuxPrivateTree(temp);
  // A regular FD is suitable for bwrap versions that inspect filter size.
  const filterPath = join(temp, ".seccomp");
  let supervised = false;
  try {
    await writeFile(filterPath, linuxSeccomp(arch), { mode: 0o600, flag: "wx" });
    const filter = await open(filterPath, "r");
    try {
      await rm(filterPath);
      checkTime();
      const args = linuxSandboxArgs(input, arch, temp, roots, coreutilsAliases, alternativeSelections);
      const child = spawn("/usr/bin/bwrap", args, {
        cwd: "/", env: {}, shell: false, stdio: [
          input.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe", filter.fd, "pipe", "pipe", "pipe",
        ],
      });
      const startup = superviseLinuxChild(child, deadline, input.signal, group, clean, input.stdin);
      supervised = true;
      return startup;
    } finally { await filter.close().catch(() => {}); }
  } catch (error) {
    if (!supervised) await clean();
    throw error;
  }
}

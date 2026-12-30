import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { linuxSystemRoots } from "../command-sandbox/linux/plan.js";
import { linuxPreflight } from "../command-sandbox/linux/preflight.js";
import { startLinuxSandbox } from "../command-sandbox/linux/start.js";
import { superviseLinuxChild } from "../command-sandbox/linux/supervise.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("../command-sandbox/linux/preflight.js", () => ({ linuxPreflight: vi.fn() }));
vi.mock("../command-sandbox/linux/supervise.js", () => ({ superviseLinuxChild: vi.fn() }));

test.each([undefined, "literal stdin"])("launches bubblewrap with the discovered tool view and a separate input descriptor for %j", async stdin => {
  vi.clearAllMocks();
  const stage = await mkdtemp(join(tmpdir(), "abot-sandbox-start-"));
  try {
    vi.mocked(linuxPreflight).mockResolvedValue({
      arch: "x64", roots: linuxSystemRoots("x64").required, group: "/abot-sandbox.slice/run-test.scope",
      coreutilsAliases: ["env"], alternativeSelections: [{ name: "awk", program: "/usr/bin/gawk" }],
    });
    await startLinuxSandbox({ directory: join(stage, "project"), relativeCwd: ".", command: "awk 1", stdin, timeoutMs: 1000 });
    expect(spawn).toHaveBeenCalledOnce();
    expect(superviseLinuxChild).toHaveBeenCalledOnce();
    const [file, args] = vi.mocked(spawn).mock.calls[0] as unknown as [string, string[]];
    expect(file).toBe("/usr/bin/bwrap");
    expect(args.join(" ")).not.toContain("literal stdin");
    expect(vi.mocked(superviseLinuxChild).mock.calls[0]![5]).toBe(stdin);
    expect(vi.mocked(spawn).mock.calls[0]![2]).toMatchObject({
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe", expect.any(Number), "pipe", "pipe", "pipe"],
    });
    for (const link of [
      ["--symlink", "/usr/bin/gnuenv", "/usr/lib/cargo/bin/coreutils/env"],
      ["--symlink", "/usr/bin/gawk", "/etc/alternatives/awk"],
    ]) {
      const at = args.indexOf(link[2]);
      expect(args.slice(at - 2, at + 1)).toEqual(link);
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
});

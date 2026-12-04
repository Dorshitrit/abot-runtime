import { realpath } from "node:fs/promises";
import { hostEnvironment, runHost, systemTool } from "./process.js";

// Microsoft/WSL#40621 first shipped in 2.9.3. Older systemd guests can clear
// Windows interoperability for other distributions at shutdown.
const minimum = [2, 9, 3] as const;
export const minimumSandboxWslVersion = minimum.join(".");

function versionParts(value: string): number[] | undefined {
  if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\.\d{1,5})?$/u.test(value)) return;
  return value.split(".").map(Number);
}

function supportsSandboxShutdown(parts: number[]): boolean {
  for (const [i, required] of minimum.entries()) {
    if (parts[i] !== required) return parts[i] > required;
  }
  return true;
}

export async function assertWindowsWslVersion(signal?: AbortSignal): Promise<void> {
  const output = await runHost({file: systemTool("wsl.exe"), env: hostEnvironment("win32"), args: ["--version"]},
    {signal, stage: "wsl_version"}).catch(() => {
      signal?.throwIfAborted();
      throw new Error("wsl2_required");
    });
  // Only the first record is the WSL product version. Later lines include the kernel and Windows build.
  const first = output.replace(/[\u0000\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "").trim().split(/\r?\n/u, 1)[0];
  const record = /^([^:：\r\n]+)[:：]\s*(\S+)\s*$/u.exec(first);
  const parts = record && /\bWSL\b/iu.test(record[1]) ? versionParts(record[2]) : undefined;
  if (!parts || !supportsSandboxShutdown(parts)) throw new Error("wsl_update_required");
}

/** An already broken WSL bridge can still identify its running WSL init.
 * If unavailable, the Windows owner performs the authoritative check. */
export async function assertRunningWslVersion(): Promise<void> {
  const info = "/usr/bin/wslinfo";
  if (await realpath(info).catch(() => "") !== "/init") return;
  const output = await runHost({file: info, args: ["--wsl-version"], env: {PATH: "/usr/bin:/bin", LANG: "C"}}).catch(() => "");
  const parts = versionParts(output.trim());
  if (parts && !supportsSandboxShutdown(parts)) throw new Error("wsl_update_required");
}

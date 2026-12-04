import { access, lstat, readFile, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { runHost } from "./process.js";

export const interopUnavailable = "wsl_windows_interop_unavailable";
export const systemShell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
export const interopEnvironment = () => ({PATH: "/usr/bin:/bin", LANG: "C"});
const systemWsl = "C:\\Windows\\System32\\wsl.exe";
const mountPath = (field: string) => field.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** Verify the most specific mount: a bind mount below the Windows drive cannot substitute the launcher. */
export function systemShellOnWindowsDrive(path: string, inventory: string, expected: typeof systemShell | typeof systemWsl = systemShell): boolean {
  if (!posix.isAbsolute(path) || path !== posix.normalize(path)) return false;
  let longest = -1, trusted = false;
  for (const line of inventory.split("\n")) {
    const [left, right] = line.split(" - ");
    if (!right) continue;
    const fields = left.split(" "), parts = right.split(" ");
    const point = mountPath(fields[4] ?? "");
    if (!point || !(path === point || path.startsWith(point === "/" ? "/" : point + "/")) || point.length < longest) continue;
    const suffix = posix.relative(point, path);
    const drive = mountPath(parts[1] ?? "").toUpperCase();
    longest = point.length;
    trusted = fields[3] === "/" && drive === "C:\\" && (parts[0] === "drvfs" ||
      (parts[0] === "9p" && parts.slice(2).join(" ").includes("aname=drvfs"))) &&
      suffix.toLowerCase() === expected.slice(3).replaceAll("\\", "/").toLowerCase();
  }
  return trusted;
}

export async function windowsPath(path: string, flag: "-u" | "-w", signal?: AbortSignal) {
  const value = await runHost({file: "/usr/bin/wslpath", args: [flag, path], env: interopEnvironment()}, {signal});
  const translated = value.replace(/\r?\n$/, "");
  if (!translated || /[\u0000-\u001f"<>|?*]/u.test(translated)) throw new Error(interopUnavailable);
  if (flag === "-w" && !(win32.isAbsolute(translated) &&
      (/^[A-Z]:\\/i.test(translated) || /^\\\\wsl(?:\.localhost|\$)\\[^\\/:]+\\/i.test(translated)) &&
      win32.normalize(translated) === translated && !translated.slice(2).includes(":"))) throw new Error(interopUnavailable);
  return translated;
}

async function interopSystemExecutable(expected: typeof systemShell | typeof systemWsl, signal?: AbortSignal): Promise<string> {
  try {
    const [path, inventory] = await Promise.all([windowsPath(expected, "-u", signal), readFile("/proc/self/mountinfo", {encoding: "utf8", signal})]);
    if (!systemShellOnWindowsDrive(path, inventory, expected) || await realpath(path) !== path) throw new Error(interopUnavailable);
    await access(path, constants.X_OK);
    return path;
  } catch { throw new Error(interopUnavailable); }
}

export const interopPowerShell = () => interopSystemExecutable(systemShell);
export const interopWslExecutable = (signal: AbortSignal) => interopSystemExecutable(systemWsl, signal);

export async function windowsSandboxBundle(moduleUrl = import.meta.url): Promise<string> {
  const source = moduleUrl.endsWith("/wsl-runtime-interop.ts");
  const bundle = fileURLToPath(new URL(source ? "../../../../dist/src/cli/host-companion-bundle.mjs" :
    "../../../cli/host-companion-bundle.mjs", moduleUrl));
  try {
    if (await realpath(bundle) !== bundle || !(await lstat(bundle)).isFile()) throw new Error();
  } catch { throw new Error("wsl_windows_worker_missing"); }
  return windowsPath(bundle, "-w");
}

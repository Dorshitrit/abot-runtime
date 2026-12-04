import type { HostInvocation } from "./process.js";
import { interopPowerShell, windowsPath, windowsSandboxBundle } from "./wsl-runtime-interop.js";
import { discoverWindowsNode, windowsWorkerProcess } from "./wsl-runtime-powershell.js";
import { assertRunningWslVersion } from "./wsl-version.js";
import { privateWindowsNode } from "./wsl-windows-node.js";

const operations = new Set(["status", "setup", "update", "passive", "preference", "enable", "disable", "auto", "command", "command-warm"]);

const operationsRequiringWslVersion = new Set(["setup", "status", "update", "command", "command-warm"]);

export async function windowsSandboxWorkerInvocation(operation: string, provision = false): Promise<HostInvocation> {
  if (!operations.has(operation) || (provision && operation !== "setup")) throw new Error("sandbox_worker_arguments");
  if (operationsRequiringWslVersion.has(operation)) await assertRunningWslVersion();
  const shell = await interopPowerShell();
  const bundle = await windowsSandboxBundle();
  const {arch, engine} = await discoverWindowsNode(shell, provision);
  const storeNode = provision && engine ? await windowsPath(engine, "-u") : undefined;
  const executable = await windowsPath(await privateWindowsNode(arch, provision, storeNode), "-w");
  return windowsWorkerProcess(shell, executable, bundle, operation);
}

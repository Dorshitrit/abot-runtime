import { SYSTEM_SANDBOX_CAPABILITY } from "../../../src/plugin-sdk/computer-access.js";
import type { SystemTargetId } from "../../../src/plugin-sdk/computer-access.js";
import {
  routeTargetId,
  type SystemRequestRoute,
  type SystemTargetSnapshot,
} from "./request-target-snapshot.js";

type CommandTargetGuidance = Readonly<{
  target: SystemTargetId;
  shell: "Bash" | "PowerShell";
  transport: "native" | "wsl_interop" | "host_companion";
  cwd: "absolute" | "runtime_relative_or_absolute";
}>;

/** Derived from captured routes and the installed adapter; never probes a target. */
export function projectSystemCommandTargets(
  snapshot: SystemTargetSnapshot,
  hasRuntimePathResolver: boolean,
): readonly CommandTargetGuidance[] {
  return Object.freeze(snapshot.map((route) => {
    const target = routeTargetId(route);
    return Object.freeze({
      target,
      shell: target === "windows" ? "PowerShell" : "Bash",
      transport: route.kind === "native" ? route.target.transport : "host_companion",
      cwd: supportsRuntimeRelativeCommandDirectory(route, hasRuntimePathResolver)
        ? "runtime_relative_or_absolute"
        : "absolute",
    });
  }));
}

export function systemCommandGuidance(
  snapshot: SystemTargetSnapshot,
  hasRuntimePathResolver: boolean,
): string {
  const targets = projectSystemCommandTargets(snapshot, hasRuntimePathResolver);
  if (targets.length === 0) return "";
  return ` Command targets: ${targets.map(describeCommandTarget).join("; ")}.` +
    " Runs as the host user, even outside the project. elevated=true requires OS approval and adds no credentials.";
}

function supportsRuntimeRelativeCommandDirectory(
  route: SystemRequestRoute,
  hasRuntimePathResolver: boolean,
): boolean {
  if (!hasRuntimePathResolver) return false;
  if (route.kind !== "native") return false;
  if (route.target.id !== "windows") return false;
  return route.target.transport === "native";
}

function describeCommandTarget(target: CommandTargetGuidance): string {
  const transport = target.transport === "host_companion"
    ? "companion, readiness unprobed"
    : target.transport;
  const cwd = target.cwd === "runtime_relative_or_absolute"
    ? "cwd absolute or agent-work-relative; workspace/ uses workspace root"
    : "absolute cwd on target";
  return `${target.target} (${target.shell}; ${transport}; ${cwd})`;
}

function isLocalSandboxRoute(route: SystemRequestRoute): boolean {
  if (route.kind !== "native") return false;
  return route.target.transport === "native";
}

function describeSandboxRoute(route: SystemRequestRoute): string {
  const id = routeTargetId(route);
  if (isLocalSandboxRoute(route)) return `${id} project or private session`;
  if (route.kind === "native") return `${id} interop unavailable`;
  if (!route.capabilities?.includes(SYSTEM_SANDBOX_CAPABILITY))
    return `${id} Companion sandbox unavailable`;
  return `${id} Companion empty workspace`;
}

function sandboxCommandGuidance(snapshot: SystemTargetSnapshot): string {
  if (!snapshot.length) return "";
  const hasWindowsTarget = snapshot.some(route => routeTargetId(route) === "windows");
  const shell = hasWindowsTarget ? "Bash (Linux Bash on Windows)" : "Bash";
  const targets = snapshot.map(describeSandboxRoute).join(", ");
  const receipts = snapshot.some(isLocalSandboxRoute)
    ? " Locally, appliedFiles counts confirmed writes. changeSetId marks pending changes or a download if workspace.temporary."
    : "";
  return ` Sandbox uses ${shell} without elevation. Use cwd '.' and relative paths. $HOME is temporary. ${targets}.${receipts}`;
}

/** Keep command contracts scoped to commands; other tools retain target availability only. */
export function systemRequestTargetGuidance(
  toolName: string,
  snapshot: SystemTargetSnapshot,
  hasRuntimePathResolver: boolean,
  sandboxed = false,
): string {
  if (!usesCommandTargetContract(toolName))
    return ` Available targets for this request: ${snapshot.map(routeTargetId).join(", ")}.`;
  if (sandboxed) return sandboxCommandGuidance(snapshot);
  return systemCommandGuidance(snapshot, hasRuntimePathResolver);
}

function usesCommandTargetContract(toolName: string): boolean {
  return toolName === "system_command";
}

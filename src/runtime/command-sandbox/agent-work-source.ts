import { lstat, realpath } from "node:fs/promises";
import { capturedIdentity } from "./workspace/contracts.js";
import { checkProjectSourceRoot } from "./workspace/policy.js";
import type { SandboxProjectIdentity } from "./request-authority.js";

/** A session without a selected project works on the environment's configured agent work folder. */
export const AGENT_WORK_SOURCE_ID = "agent-work";

export type AgentWorkSourceIdentity = SandboxProjectIdentity & Readonly<{source: "agent_work"}>;

export function isAgentWorkSource(identity: SandboxProjectIdentity | undefined): identity is AgentWorkSourceIdentity {
  return identity?.source === "agent_work" && identity.id === AGENT_WORK_SOURCE_ID;
}

/** Capture the configured folder only when it is a real directory that the source-root policy accepts. */
export async function captureAgentWorkSource(directory: string | undefined): Promise<AgentWorkSourceIdentity | undefined> {
  if (!directory) return;
  try {
    if (await realpath(directory) !== directory) return;
    const info = await lstat(directory, {bigint: true});
    if (!info.isDirectory() || info.ino <= 0n) return;
    const identity: AgentWorkSourceIdentity = Object.freeze({id: AGENT_WORK_SOURCE_ID, directory, device: String(info.dev),
      inode: String(info.ino), birthtimeNs: String(info.birthtimeNs), source: "agent_work"});
    checkProjectSourceRoot(directory, {rootIdentity: capturedIdentity(info), trustedAgentWorkRoot: directory, selectedProject: identity});
    return identity;
  } catch {
    return;
  }
}

/** Writeback authority for this source comes from the sandbox service's own configured folder. */
export async function isConfiguredAgentWorkSource(identity: SandboxProjectIdentity | undefined,
  configuredAgentWorkDir: string): Promise<boolean> {
  if (!isAgentWorkSource(identity)) return false;
  const configured = await realpath(configuredAgentWorkDir).catch(() => undefined);
  return configured === identity.directory;
}

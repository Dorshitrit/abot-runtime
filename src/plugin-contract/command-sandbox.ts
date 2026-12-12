import type { SandboxRemainingChanges } from "./sandbox-writeback.js";
import type { Readable } from "node:stream";
import type { RuntimeToolPathResolver } from "../capabilities/tool-types.js";

/**
 * A plugin may request a command in the user's selected project. The host
 * validates the source directory and stages a private copy before launch.
 * Network access, environment, mounts and host handles are host policy.
 */
export type SandboxCommandRequest = Readonly<{
  command: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
}>;

export type SandboxWorkspaceReceipt = Readonly<{
  /** Session workspace with downloadable snapshots and no project write authority. */
  temporary?: true;
  /** Content-free, request-bound host manifest for the conversation UI. */
  fileReceiptId?: string;
  /** Host outcomes for a project proposal with outstanding changes. No file contents or host paths. */
  remainingChanges?: SandboxRemainingChanges;
  includedFiles: number;
  excludedInputs: number;
  excludedOutputs: number;
}>;

export type SandboxCommandResult = Readonly<{
  exitCode: number | null;
  timedOut?: true;
  workspace?: SandboxWorkspaceReceipt;
  /** Positive count of files the host confirmed it wrote to the selected project. */
  appliedFiles?: number;
  /** Opaque reference to a temporary export or project changes awaiting review. */
  changeSetId?: string;
}>;

export type SandboxCommandProcess = Readonly<{
  stdout: Readable;
  stderr: Readable;
  /** Settles after the command tree has finished and its changes are captured. */
  completion: Promise<SandboxCommandResult>;
  cancel(): void;
}>;

/** Present for participating operations when the user requires isolation. */
export type PluginCommandSandbox = Readonly<{
  start(request: SandboxCommandRequest, requestPaths?: RuntimeToolPathResolver): Promise<SandboxCommandProcess>;
}>;

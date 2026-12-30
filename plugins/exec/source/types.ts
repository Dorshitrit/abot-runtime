import type { SandboxWorkspaceReceipt, ToolProcessStreamBounds } from "../../../src/plugin-sdk/index.js";
import type { WorkFolderFailure } from "../../../src/plugin-sdk/work-folder-writeback.js";
import type { ExecOutputBody } from "./output-contracts.js";

export type ExecActionSummary = Readonly<{
  type: string;
  target?: string;
  details?: string;
}>;

export type ExecTerminationReason =
  | "aborted"
  | "cancelled"
  | "completed"
  | "hard_timeout"
  | "idle_timeout"
  | "output_storage_failed"
  | "sandbox_failed"
  | "stdin_failed"
  | "spawn_failed";

export type ExecStreamSnapshot = Readonly<{
  text: string;
  metadata: ToolProcessStreamBounds;
  sawOutput: boolean;
  /** Plugin-private disk receipt; never projected as model instructions. */
  body?: ExecOutputBody;
}>;

export type ExecProcessSnapshot = Readonly<{
  processId: string;
  status: "running" | "settled";
  /** Live only. The sandbox is waiting to dispatch this command. */
  queued?: true;
  nextCursor?: number;
  /** Plugin-private terminal presentation reservation; never persisted. */
  deliveryId?: string;
  exitCode?: number;
  changeSetId?: string;
  appliedFiles?: number;
  workspace?: SandboxWorkspaceReceipt;
  /** True for an ambiguous removal, or a specific host-side work folder failure. */
  sandboxWritebackWithheld?: true | WorkFolderFailure;
  stdout: ExecStreamSnapshot;
  stderr: ExecStreamSnapshot;
  terminationReason?: ExecTerminationReason;
  elapsedMs: number;
  outputFailure?: Readonly<{
    code: string;
    stdoutBytes: number;
    stderrBytes: number;
  }>;
}>;

export type ExecFilesystemEntry = Readonly<{
  kind: "directory" | "file" | "other" | "symlink";
  mode: number;
  size: number;
  mtimeMs: number;
  contentHash?: string;
  linkTarget?: string;
}>;

export type ExecFilesystemSnapshot = Readonly<{
  absoluteRoot: string;
  logicalRoot: string;
  rootExists: boolean;
  complete: boolean;
  entries: ReadonlyMap<string, ExecFilesystemEntry>;
}>;

export type ExecFilesystemDelta = Readonly<{
  observedStateChange: boolean;
  changedEntryCount: number;
  actions: readonly ExecActionSummary[];
  observation: Readonly<{
    complete: boolean;
    actionLimit: number;
    actionsTruncated: boolean;
  }>;
}>;

export type ExecWorkingDirectory = Readonly<{
  absolutePath: string;
  logicalPath: string;
}>;

export type PendingExecExecution = Readonly<{
  sandboxed?: true;
  commandPreview: string;
  cwd: ExecWorkingDirectory;
  filesystemStateBefore: ExecFilesystemSnapshot | null;
  hardTimeoutMs: number;
  idleTimeoutMs: number;
}>;

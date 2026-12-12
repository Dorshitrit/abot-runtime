import type { BigIntStats } from "node:fs";
import type { SandboxProjectIdentity } from "../request-authority.js";

export const workspaceLimits = Object.freeze({
  entries: 24_000, files: 10_000, fileBytes: 2 * 1024 * 1024, totalBytes: 128 * 1024 * 1024,
  directoryEntries: 8000, depth: 48, durationMs: 90_000, packetBytes: 3 * 1024 * 1024,
});

export type WorkspaceIdentity = Readonly<{
  device: string; inode: string; birthtimeNs: string; mtimeNs: string; ctimeNs: string;
  size: number; mode: number; links: number;
}>;
export type WorkspaceBaselineFile = WorkspaceIdentity & Readonly<{ text: string; sha256: string }>;
export type WorkspaceBaseline = Readonly<{
  rootIdentity: WorkspaceIdentity; files: ReadonlyMap<string, WorkspaceBaselineFile>;
  directories: ReadonlyMap<string, WorkspaceIdentity>;
  ignoreFingerprint?: string;
  protectedPaths?: readonly string[]; omittedPaths?: ReadonlySet<string>; trustedAgentWorkRoot?: string;
  selectedProject?: SandboxProjectIdentity;
}>;
export type WorkspaceEntry = { name: string; kind: "file" | "directory" | "special"; identity: WorkspaceIdentity };
export type DirectoryRequest = {
  sourceRoot: string; relative: string; identity: WorkspaceIdentity; rootIdentity: WorkspaceIdentity;
  signal: AbortSignal; linuxMount?: string; directoriesOnly?: boolean;
};
export type WorkspaceOmissions = {
  protectedPath: number; ignored: number; special: number; linked: number; binary: number;
  secretContent: number; unsupportedName: number; dependencyTree: number; oversized: number;
};

export function capturedIdentity(s: BigIntStats): WorkspaceIdentity {
  return {
    device: String(s.dev), inode: String(s.ino), birthtimeNs: String(s.birthtimeNs),
    mtimeNs: String(s.mtimeNs), ctimeNs: String(s.ctimeNs), size: Number(s.size),
    mode: Number(s.mode & 0o777n), links: Number(s.nlink),
  };
}

export function sameWorkspaceIdentity(a: WorkspaceIdentity, b: WorkspaceIdentity): boolean {
  return a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size && a.mode === b.mode && a.links === b.links;
}

export function sameDirectoryIdentity(a: WorkspaceIdentity, b: WorkspaceIdentity): boolean {
  // Adding a sibling changes directory timestamps without replacing the directory.
  return a.device === b.device && a.inode === b.inode && a.birthtimeNs === b.birthtimeNs;
}

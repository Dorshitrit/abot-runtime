import type { SessionProject } from "../../sessions/project-binding.js";

export const checkpointLimits = Object.freeze({
  fileBytes: 1024 * 1024,
  pointBytes: 16 * 1024 * 1024,
  files: 2048,
  storedBytes: 128 * 1024 * 1024,
  points: 32,
  ageMs: 30 * 24 * 60 * 60 * 1000,
  scanMs: 15_000,
});

export type CheckpointTarget = {
  project: SessionProject;
  runtimeDir: string;
  protectedPaths?: readonly string[];
  signal?: AbortSignal;
};

export type CheckpointFile =
  | { kind: "file"; path: string; bytes: string; sha256: string; mode: number }
  | { kind: "missing"; path: string };

export type CheckpointSummary = {
  id: string;
  createdAt: string;
  status: "complete" | "partial";
  skipped: number;
  fileCount: number;
};

export type ProjectCheckpoint = CheckpointSummary & {
  version: 1;
  projectId: string;
  sessionId: string;
  requestId: string;
  /** Present on individual file backups, which may occur repeatedly during one request. */
  mutationId?: string;
  rootIdentity: string;
  files: CheckpointFile[];
};

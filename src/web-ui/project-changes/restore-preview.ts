import type { CheckpointFile } from "../../runtime/project-checkpoints/contracts.js";
import { readCheckpointWorktreeFile } from "../../runtime/project-checkpoints/eligibility.js";
import { compareProjectText } from "./line-diff.js";
import { directoryBinding, observeRestoreTarget, type RestoreTarget } from "./restore-file.js";

export type RestorePreviewFile = {
  id: string; path: string;
  action: "create" | "replace" | "delete" | "unchanged" | "unavailable";
  currentBytes: number | null; savedBytes: number | null;
  patch?: string;
};
export type ObservedRestoreFile = { view: RestorePreviewFile; version: string; saved: CheckpointFile; target?: RestoreTarget };
type Scope = Parameters<typeof readCheckpointWorktreeFile>[0];

function readableText(bytes: Buffer | null): string | undefined {
  if (!bytes) return "";
  if (bytes.length > 128 * 1024 || bytes.includes(0)) return;
  try { return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes); }
  catch { return; }
}

function previewPatch(path: string, current: Buffer | null, saved: Buffer | null): string | undefined {
  const before = readableText(current);
  const after = readableText(saved);
  if (before === undefined || after === undefined) return;
  const diff = compareProjectText(path, before, after, current ? "100644" : null, saved ? "100644" : null);
  return diff.status === "text" ? diff.patch : undefined;
}

type ReadFile = (path: string) => ReturnType<typeof readCheckpointWorktreeFile>;

export async function observeRestoreFile(scope: Scope, saved: CheckpointFile, id: string, showPatch: boolean,
  read: ReadFile = path => readCheckpointWorktreeFile(scope, path)): Promise<ObservedRestoreFile> {
  const savedBytes = saved.kind === "file" ? Buffer.from(saved.bytes, "base64") : null;
  const base = { id, path: saved.path, savedBytes: savedBytes?.length ?? null };
  const unavailable: ObservedRestoreFile = {
    saved, version: "unavailable", view: { ...base, action: "unavailable", currentBytes: null },
  };
  const current = await read(saved.path).catch(() => null);
  if (!current || current.kind === "skipped") return unavailable;
  const bytes = current.kind === "file" ? current.bytes : null;
  const view = { ...base, currentBytes: bytes?.length ?? null };
  const digest = current.kind === "file" ? current.sha256 : null;
  const savedDigest = saved.kind === "file" ? saved.sha256 : null;
  if (digest === savedDigest) return { saved, version: current.version, view: { ...view, action: "unchanged" } };
  const target = await observeRestoreTarget(scope.project.directory, saved.path, digest).catch(() => null);
  if (!target) return unavailable;
  const version = JSON.stringify([current.version, digest, target.anchor, directoryBinding(target.parent), target.expected]);
  const action = current.kind === "missing" ? "create" : saved.kind === "missing" ? "delete" : "replace";
  const patch = showPatch ? previewPatch(saved.path, bytes, savedBytes) : undefined;
  return { saved, version, target, view: { ...view, action, ...(patch === undefined ? {} : { patch }) } };
}

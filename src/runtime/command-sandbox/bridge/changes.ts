import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { workspaceLimits } from "../workspace/contracts.js";
import { collectExclusions } from "../workspace/exclusions.js";
import { omissionForName, protectedWorkspaceText } from "../workspace/policy.js";
import type { GuestProjectFileTracking } from "./project-file-tracking.js";

export type InputFingerprint = Readonly<{ sha256: string; executable: boolean }>;
export type DirectoryChanges = { created: string[]; removed: string[] };
export type GuestChange = Readonly<{ path: string; after: string | null; executable: boolean; removed?: true; renamedFrom?: string }>;
export const changeLimits = { count: 128, bytes: 8 * 1024 * 1024 };

export function relativeName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 &&
    value.split("/").length <= workspaceLimits.depth && value.split("/").every(part => !omissionForName(part));
}

export function fingerprint(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// npm installs into the disposable guest before the command starts. Only that
// unchanged tree is an input. A new file anywhere inside it is an excluded output.
// Both scans run on a quiescent tree. Never follow links or read package contents.
export async function installedModulesStamp(directory: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  let entries = 0;
  async function visit(path: string, depth: number): Promise<boolean> {
    signal.throwIfAborted();
    if (++entries > workspaceLimits.entries || depth > workspaceLimits.depth) return false;
    const stat = lstatSync(path, {bigint: true});
    hash.update(JSON.stringify([path, String(stat.dev), String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size)]));
    if (stat.isDirectory()) {
      for await (const entry of await opendir(path)) {
        if (entry.name.includes("\ufffd") || !await visit(join(path, entry.name), depth + 1)) return false;
      }
    }
    return true;
  }
  try {
    if (await visit(join(directory, "node_modules"), 0)) return hash.digest("hex");
  } catch {
    // Unreadable metadata cannot justify ignoring an excluded output.
    signal.throwIfAborted();
  }
}

/** Only read the quiescent, disposable Linux tree after its PID namespace has closed. */
export async function collectGuestChanges(directory: string, baseline: ReadonlyMap<string, InputFingerprint>, signal: AbortSignal,
  tracking?: GuestProjectFileTracking, originalDirectories?: ReadonlySet<string>, installedModules?: string) {
  const remaining = new Set(baseline.keys());
  const inputDirectories = new Set(originalDirectories);
  const missingDirectories = new Set(originalDirectories);
  missingDirectories.delete("");
  const created: string[] = [];
  for (const path of baseline.keys()) {
    const parts = path.split("/");
    for (let end = 1; end < parts.length; ++end) inputDirectories.add(parts.slice(0, end).join("/"));
  }
  const changes: GuestChange[] = [];
  const renameSources = new Map<string, string>();
  const equivalentDestinations: GuestChange[] = [];
  const exclusions = collectExclusions("export");
  let entries = 0, readBytes = 0, changeBytes = 0;
  function include(change: GuestChange) {
    changeBytes += change.after === null ? 0 : Buffer.byteLength(change.after);
    if (changes.length >= changeLimits.count || changeBytes > changeLimits.bytes) throw new Error("sandbox_diff_limit");
    changes.push(change);
  }
  async function walk(parent: string): Promise<void> {
    let empty = true;
    for await (const entry of await opendir(join(directory, parent))) {
      empty = false;
      signal.throwIfAborted();
      if (++entries > workspaceLimits.entries) throw new Error("sandbox_diff_inventory_limit");
      const path = parent ? parent + "/" + entry.name : entry.name;
      if (path === "node_modules" && installedModules && installedModules === await installedModulesStamp(directory, signal)) continue;
      if (!relativeName(path)) { exclusions.add(omissionForName(entry.name) ?? "unsupportedName", path); continue; }
      const original = baseline.get(path);
      remaining.delete(path);
      if (entry.isDirectory()) {
        if (original) throw new Error("sandbox_diff_type_changed");
        missingDirectories.delete(path);
        await walk(path);
        continue;
      }
      if (!entry.isFile()) {
        if (original || inputDirectories.has(path)) throw new Error("sandbox_diff_type_changed");
        exclusions.add(entry.isSymbolicLink() ? "linked" : "special", path);
        continue;
      }
      if (inputDirectories.has(path)) throw new Error("sandbox_diff_type_changed");
      const fd = await open(join(directory, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await fd.stat({bigint: true});
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > workspaceLimits.fileBytes) {
          if (original) throw new Error("sandbox_diff_unsupported_change");
          exclusions.add(!stat.isFile() ? "special" : stat.nlink !== 1n ? "linked" : "oversized", path);
          continue;
        }
        readBytes += Number(stat.size);
        if (readBytes > workspaceLimits.totalBytes) throw new Error("sandbox_diff_inventory_limit");
        const data = await fd.readFile();
        const executable = Boolean(stat.mode & 0o111n);
        const source = tracking?.renamedFrom(path, stat);
        const unchanged = original && original.sha256 === fingerprint(data) && executable === original.executable;
        if (unchanged && !source) continue;
        let after: string;
        try { after = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
        catch { if (original) throw new Error("sandbox_diff_binary_change"); exclusions.add("binary", path); continue; }
        if (after.includes("\0") || protectedWorkspaceText(after)) {
          if (original) throw new Error("sandbox_diff_protected_change");
          exclusions.add(after.includes("\0") ? "binary" : "secretContent", path);
          continue;
        }
        const change = {path, after, executable};
        if (source) renameSources.set(path, source);
        if (unchanged) equivalentDestinations.push(change);
        else include(change);
      } finally { await fd.close(); }
    }
    // A directory containing even an omitted entry is not an empty leaf.
    if (empty && parent && originalDirectories && !inputDirectories.has(parent)) created.push(parent);
  }
  await walk("");
  const directoryCount = created.length + missingDirectories.size;
  if (directoryCount > changeLimits.count) throw new Error("sandbox_diff_limit");
  const directories = directoryCount ? {created, removed: [...missingDirectories]} : undefined;
  // A source that is still present may have been replaced or exchanged. Keep its ordinary diff only.
  for (const [path, source] of renameSources) {
    if (!remaining.has(source) || (baseline.has(path) && !await tracking?.removed(path))) renameSources.delete(path);
  }
  for (const change of equivalentDestinations) if (renameSources.has(change.path)) include(change);
  for (const path of remaining) {
    const removed = await tracking?.removed(path);
    include({path, after: null, executable: false, ...(removed ? {removed: true} : {})});
  }
  const details = exclusions.details();
  const omitted = details.reduce((sum, entry) => sum + entry.count, 0);
  return {changes: changes.map(change => renameSources.has(change.path)
    ? {...change, renamedFrom: renameSources.get(change.path)!} : change), omitted,
    ...(omitted ? {exclusions: details} : {}), ...(directories ? {directories} : {})};
}

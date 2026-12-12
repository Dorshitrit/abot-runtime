import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileStatVersion } from "../file-stat-version.js";
import { ProjectChangesError } from "./git-read-error.js";
import { isProjectRelativePath } from "./relative-path.js";

export type ProjectFileState = { version: string; kind: "file" | "missing" | "unsupported"; size: number; identity?: readonly string[]; leafSymlink?: boolean };
export async function readProjectFileState(directory: string, path: string, requiredDevice?: bigint): Promise<ProjectFileState> {
  if (!isProjectRelativePath(path)) throw new ProjectChangesError("project_changes_reference_invalid", "Invalid project file.");
  const parts = path.split("/");
  let current = directory;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try { info = await lstat(current, { bigint: true }); }
    catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return { version: "missing", kind: "missing", size: 0 };
      throw error;
    }
    const version = fileStatVersion(info);
    if (requiredDevice !== undefined && (info.dev !== requiredDevice || info.ino <= 0n || (info.isFile() && info.nlink !== 1n)))
      return {version, kind: "unsupported", size: Number(info.size)};
    if (info.isSymbolicLink()) return { version, kind: "unsupported", size: Number(info.size), leafSymlink: index === parts.length - 1 };
    if (index < parts.length - 1) {
      if (!info.isDirectory()) return { version, kind: "unsupported", size: Number(info.size) };
      continue;
    }
    if (!info.isFile()) return { version, kind: "unsupported", size: Number(info.size) };
    if (await realpath(current) !== current) return { version, kind: "unsupported", size: Number(info.size) };
    return { version, kind: "file", size: Number(info.size), identity: [info.ctimeNs, info.mtimeNs, info.dev & 0xffffffffn, info.ino & 0xffffffffn, info.size, info.mode & 0o111n].map(String) };
  }
  throw new ProjectChangesError("project_changes_reference_invalid", "Invalid project file.");
}

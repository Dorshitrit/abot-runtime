import { createHash } from "node:crypto";
import { join } from "node:path";
import { readBoundedRegularFile } from "../../plugin-sdk/files.js";
import { PROJECT_FILE_BYTES, PROJECT_IDENTITY_BYTES, ProjectChangesError } from "./contracts.js";
import { readProjectFileState } from "../../shared/project-files/file-state.js";
export { readProjectFileState, type ProjectFileState } from "../../shared/project-files/file-state.js";

export type ProjectContent = { status: "text"; text: string; hash: string } | { status: "binary"; hash: string } | { status: "too_large"; hash: string; text?: string } | { status: "unavailable" };
export async function readProjectContent(directory: string, path: string, algorithm: "sha1" | "sha256", signal?: AbortSignal): Promise<ProjectContent> {
  const state = await readProjectFileState(directory, path);
  if (state.kind !== "file") return { status: "unavailable" };
  // Identity reads may exceed the text limit; they still have a fixed memory bound.
  if (state.size > PROJECT_IDENTITY_BYTES) return { status: "too_large", hash: "" };
  const result = await readBoundedRegularFile(join(directory, path), { rootPath: directory, maxBytes: PROJECT_IDENTITY_BYTES, ...(signal ? { signal } : {}) });
  if (!result.ok) throw new ProjectChangesError("project_changes_stale", "The project file changed during its read.", 409);
  const hash = createHash(algorithm).update(`blob ${result.bytes.length}\0`).update(result.bytes).digest("hex");
  if (result.bytes.includes(0)) return { status: "binary", hash };
  try { return { status: result.bytes.length > PROJECT_FILE_BYTES ? "too_large" : "text", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.bytes), hash }; }
  catch { return { status: "binary", hash }; }
}
export function projectFileId(rootIdentity: string, path: string): string {
  return createHash("sha256").update(JSON.stringify([rootIdentity, path])).digest("hex");
}

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { requireGitRead, type GitRead } from "../../shared/project-files/git-process.js";
import { readProjectMetadata, type ProjectMetadata } from "../../shared/project-files/git-metadata.js";

export async function checkpointInventory(git: GitRead, directory: string) {
  const headResult = await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
  const head = headResult.code === 1 ? null : requireGitRead(headResult).toString("utf8").trim();
  if (head && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) throw new Error("project_checkpoint_git_scope");
  const metadata = await readProjectMetadata({head, git});
  const indexPath = requireGitRead(await git(["rev-parse", "--git-path", "index"])).toString("utf8").replace(/\r?\n$/u, "");
  const index = await stat(resolve(directory, indexPath), {bigint: true}).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return {metadata, indexMtime: index?.mtimeNs ?? null};
}

/** A Git link belongs to a different working tree even when its .git marker was removed. */
export function hasUnsupportedGitAncestor(metadata: ProjectMetadata, path: string): boolean {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const name = parts.slice(0, depth).join("/");
    if ([metadata.tree.get(name)?.mode, metadata.index.get(name)?.mode].some(mode =>
      mode !== undefined && mode !== "100644" && mode !== "100755")) return true;
  }
  return false;
}

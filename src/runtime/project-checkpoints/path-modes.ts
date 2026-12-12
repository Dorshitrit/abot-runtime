import { requireGitRead, type GitRead } from "../../shared/project-files/git-process.js";

/** A single-file backup should inspect only that path and its ancestors, even in a large repository. */
export async function checkpointGitPathAllowed(git: GitRead, path: string): Promise<boolean> {
  const revision = await git(["rev-parse", "--verify", "--quiet", "HEAD"]);
  const head = revision.code === 1 ? null : requireGitRead(revision).toString("utf8").trim();
  if (head && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) throw new Error("project_checkpoint_git_scope");
  let prefix = "";
  for (const part of path.split("/")) {
    prefix = prefix ? prefix + "/" + part : part;
    // ls-files otherwise treats a literal directory path as its entire subtree.
    const subtree = prefix.replace(/[\\*?\[\]]/gu, "\\$&") + "/**";
    const [tree, index] = await Promise.all([
      head ? git(["ls-tree", "-z", head, "--", "./" + prefix]) : undefined,
      git(["--no-literal-pathspecs", "ls-files", "--stage", "-z", "--", ":(literal)" + prefix, ":(exclude,glob)" + subtree]),
    ]);
    for (const result of [tree, index]) {
      if (!result) continue;
      const entries = requireGitRead(result).toString("utf8").split("\0").filter(Boolean);
      for (const entry of entries) {
        if (entry.slice(entry.indexOf("\t") + 1) !== prefix) throw new Error("project_checkpoint_git_scope");
        const mode = entry.slice(0, 6);
        if (result === tree && mode === "040000") continue;
        if (mode !== "100644" && mode !== "100755") return false;
      }
    }
  }
  return true;
}

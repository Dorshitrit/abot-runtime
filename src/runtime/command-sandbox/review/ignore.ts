import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { workspaceGitPolicy, workspaceIgnoreContext } from "../workspace/git-inventory.js";
import { capturedIdentity, sameWorkspaceIdentity, type WorkspaceBaseline } from "../workspace/contracts.js";

type PathAllowed = (path: string) => Promise<boolean>;
const run = promisify(execFile);

/** Check the staged view of each applicable .gitignore before accepting new output names. */
export async function sameStagedIgnoreRules(root: string, path: string, baseline: WorkspaceBaseline) {
  const parts = path.split("/").slice(0, -1);
  for (let i = 0; i <= parts.length; ++i) {
    const name = posix.join(...parts.slice(0, i), ".gitignore");
    if (baseline.omittedPaths?.has(name)) return false;
    const expected = baseline.files.get(name);
    let current;
    try { current = await lstat(join(root, name), {bigint: true}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
    if (expected ? !current?.isFile() || !sameWorkspaceIdentity(capturedIdentity(current), expected) : current) return false;
  }
  return true;
}

/** Use the same fixed Git and config exclusions as the input inventory. A synthetic
 * repository lets Git interpret real .gitignore syntax in a non-repository workspace. */
export async function withReviewIgnore<T>(root: string, privateRoot: string, dedicatedWork: boolean,
  action: (allowed: PathAllowed) => Promise<T>, signal?: AbortSignal, expected?: string): Promise<T> {
  const context = await workspaceIgnoreContext(root, dedicatedWork, signal);
  const {git, stamp, standalone} = context;
  const {args: flags, env} = workspaceGitPolicy();
  if (process.platform === "darwin" || process.platform === "win32") flags.push("-c", "core.ignoreCase=true");
  const options = {cwd: root, env, windowsHide: true, timeout: 4000, maxBuffer: 32_768, signal};
  let temporary: string | undefined;
  try {
    if (!stamp || (expected !== undefined && stamp !== expected)) return await action(async () => false);
    if (!git) return await action(async path => {
      if (!standalone || (await workspaceIgnoreContext(root, dedicatedWork, signal)).stamp !== stamp) return false;
      // Staging already rejects an unevaluable .gitignore when Git is absent.
      const parts = path.split("/").slice(0, -1);
      for (let i = 0; i <= parts.length; ++i) {
        try { await lstat(join(root, ...parts.slice(0, i), ".gitignore")); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false; }
      }
      return true;
    });
    if (standalone) {
      temporary = await mkdtemp(join(privateRoot, ".ignore-"));
      await Promise.all([mkdir(join(temporary, "objects")), mkdir(join(temporary, "refs")),
        writeFile(join(temporary, "HEAD"), "ref: refs/heads/empty\n", {mode: 0o600})]);
      flags.unshift("--git-dir=" + temporary, "--work-tree=" + root);
    }
    return await action(async path => {
      if (signal?.aborted || (await workspaceIgnoreContext(root, dedicatedWork, signal)).stamp !== stamp) return false;
      try { await run(git, [...flags, "check-ignore", "--no-index", "--quiet", "--", "./" + path], options); }
      catch (error) {
        return (error as {code?: number}).code === 1 && (await workspaceIgnoreContext(root, dedicatedWork, signal)).stamp === stamp;
      }
      return false;
    });
  } finally { if (temporary) await rm(temporary, {recursive: true, force: true}); }
}

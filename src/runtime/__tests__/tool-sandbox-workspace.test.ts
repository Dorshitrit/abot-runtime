import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";

let root: string, project: string, scratch: string, stateDir: string;
const run = (relativeCwd = ".", signal?: AbortSignal) =>
  stageSandboxWorkspace({ sourceRoot: project, scratchParent: scratch, stateDir, relativeCwd, signal });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "abot-workspace-input-"));
  project = join(root, "project"); scratch = join(root, "scratch"); stateDir = join(root, "state-dir");
  await Promise.all([mkdir(project), mkdir(scratch), mkdir(stateDir)]);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test("a new working directory must exist before a command can start there", async () => {
  await expect(run("new-folder")).rejects.toThrow("sandbox_workspace_cwd_unavailable");
  expect(await readdir(project)).toEqual([]);
  const parent = await run(".");
  await parent.dispose();
  await mkdir(join(project, "new-folder"));
  const child = await run("new-folder");
  expect(child.cwd).toBe(join(child.directory, "new-folder"));
  await child.dispose();
});

test("stages exact source bytes and keeps the original file identity outside the tool workspace", async () => {
  await mkdir(join(project, "src"));
  const source = "\ufeffhello\r\n";
  await writeFile(join(project, "src", "hello.txt"), source);
  const staged = await run("src");
  expect(await readFile(join(staged.cwd, "hello.txt"), "utf8")).toBe(source);
  expect(staged.baseline.files.get("src/hello.txt")).toMatchObject({ text: source, size: Buffer.byteLength(source) });
  await writeFile(join(staged.cwd, "hello.txt"), "unapplied");
  expect(await readFile(join(project, "src", "hello.txt"), "utf8")).toBe(source);
  expect(staged.baseline.files.get("src/hello.txt")?.text).toBe(source);
  await staged.dispose();
  expect(await readdir(scratch)).toEqual([]);
});

test("omits protected names, linked files, binary data, secrets and dependency trees", async () => {
  await Promise.all([mkdir(join(project, ".ssh")), mkdir(join(project, "node_modules"))]);
  await writeFile(join(project, "report.txt"), "display");
  await writeFile(join(project, ".env"), "server password");
  await writeFile(join(project, "readme.md"), "password: fixture-only");
  await writeFile(join(project, "image.bin"), Buffer.from([0, 255]));
  await writeFile(join(project, "lib.txt"), "ordinary");
  await link(join(project, "lib.txt"), join(project, "other.txt"));
  if (process.platform !== "win32") await symlink(join(root, "state-dir"), join(project, "host-link"));
  const staged = await run();
  expect(await readdir(staged.directory)).toEqual(["report.txt"]);
  expect(staged.receipt.omitted).toMatchObject({ protectedPath: 2, binary: 1, linked: 2, secretContent: 1, dependencyTree: 1 });
  expect([...staged.baseline.files.keys()]).toEqual(["report.txt"]);
  await staged.dispose();
});

test("keeps tracked worktree and untracked source, honors ignored files without running project hooks", async () => {
  const git = (args: string[]) => promisify(execFile)("git", args, { cwd: project });
  await git(["init", "-q"]);
  await writeFile(join(project, ".gitignore"), "ignored.txt\nlocal.txt\n");
  await writeFile(join(project, "local.txt"), "indexed version");
  await git(["-c", "core.hooksPath=" + join(root, "unused"), "add", "-f", "local.txt"]);
  await git(["config", "core.fsmonitor", join(project, "missing-fsmonitor")]);
  await writeFile(join(project, "local.txt"), "uncommitted");
  await writeFile(join(project, "ignored.txt"), "private ignored content");
  await writeFile(join(project, "new.txt"), "untracked");
  const staged = await run();
  expect(await readFile(join(staged.directory, "local.txt"), "utf8")).toBe("uncommitted");
  expect(await readFile(join(staged.directory, "new.txt"), "utf8")).toBe("untracked");
  expect(staged.baseline.files.has("ignored.txt")).toBe(false);
  expect(staged.receipt.omitted.ignored).toBe(1);
  await staged.dispose();
});

test("applies ignore rules to non-Git input and excludes state and scratch located in the project", async () => {
  stateDir = join(project, "local-state");
  scratch = join(project, "staging");
  await Promise.all([mkdir(stateDir), mkdir(scratch)]);
  await writeFile(join(project, ".gitignore"), "*.internal\n");
  await writeFile(join(project, "one.internal"), "excluded");
  await writeFile(join(project, "keep.txt"), "included");
  await writeFile(join(stateDir, "runtime.txt"), "private config");
  const staged = await run();
  expect((await readdir(staged.directory)).sort()).toEqual([".gitignore", "keep.txt"]);
  expect(staged.receipt.omitted).toMatchObject({ protectedPath: 2, ignored: 1 });
  await staged.dispose();
});

test("refuses a protected manifest, broad source, forbidden cwd, over-limit file and pre-aborted input", async () => {
  await writeFile(join(project, "package.json"), '{"password":"dummy"}');
  await expect(run()).rejects.toThrow("sandbox_workspace_manifest_omitted");
  expect(await readdir(scratch)).toEqual([]);
  await expect(stageSandboxWorkspace({ sourceRoot: homedir(), relativeCwd: ".", stateDir, scratchParent: scratch })).rejects.toThrow("sandbox_workspace_broad_root");
  await expect(run("../state-dir")).rejects.toThrow("sandbox_workspace_cwd_unavailable");
  await expect(run(".ssh")).rejects.toThrow("sandbox_workspace_cwd_unavailable");
  await writeFile(join(project, "package.json"), "{}");
  await writeFile(join(project, "large.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
  const large = run();
  await expect(large).rejects.toThrow("sandbox_workspace_file_limit");
  await expect(large).rejects.toMatchObject({exclusion: {
    stage: "input", reason: "oversized", count: 1, maxBytes: 2 * 1024 * 1024, paths: ["large.txt"],
  }});
  const abort = new AbortController(); abort.abort();
  await expect(run(".", abort.signal)).rejects.toThrow();
  expect(await readdir(scratch)).toEqual([]);
});

test("stages the explicitly selected agent-work folder inside an ignored runtime and refuses its parent", async () => {
  await promisify(execFile)("git", ["init", "-q"], {cwd: project});
  await writeFile(join(project, ".gitignore"), ".runtime/\n");
  const runtime = join(project, ".runtime", "dev");
  const work = join(runtime, "agent-work");
  await mkdir(work, {recursive: true});
  await writeFile(join(work, "report.txt"), "ordinary");
  const request = {relativeCwd: ".", sourceRoot: work, scratchParent: scratch, stateDir, trustedAgentWorkRoot: work};
  const staged = await stageSandboxWorkspace(request);
  expect(await readFile(join(staged.cwd, "report.txt"), "utf8")).toBe("ordinary");
  await staged.dispose();
  await expect(stageSandboxWorkspace({...request, sourceRoot: runtime})).rejects.toThrow("sandbox_workspace_sensitive_root");
});

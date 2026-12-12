import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { bindSandboxRequestPaths, resolveSandboxRequest } from "../command-sandbox/request-authority.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";

test("consecutive commands stage the current source and exclusions into independent workspaces", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-repeat-stage-")));
  const project = join(root, "source");
  const scratch = join(root, "scratch");
  const callbacks: (() => void | Promise<void>)[] = [];
  try {
    await Promise.all([mkdir(project), mkdir(scratch)]);
    const runtimeDirectory = join(root, "runtime");
    const stateDir = join(runtimeDirectory, "command-sandbox");
    await mkdir(stateDir, {recursive: true});
    const host = {agentWorkDir: project, workspaceDir: project, stateDir};
    const paths = await bindSandboxRequestPaths({sessionId: "staging-test", session: {id: "staging-test"}, runtimeDirectory,
      requestWorkingDirectory: project, agentWorkDirectory: project, onDispose: callback => { callbacks.push(callback); }});
    const stage = async () => {
      const grant = await resolveSandboxRequest(paths.resolver, stateDir, ".");
      if (grant.kind !== "project") throw new Error("expected configured work directory");
      return (await prepareCommandProject(grant.target, host, scratch, true, grant.signal)).workspace;
    };

    for (const path of ["note", "removed", "renamed", "linked", "now-ignored", "private-later"])
      await writeFile(join(project, path), "before");
    await writeFile(join(project, ".gitignore"), "hidden\n");
    await writeFile(join(project, "hidden"), "previously ignored");
    await writeFile(join(project, "binary"), Buffer.from([0, 255]));

    const first = await stage();
    expect([...first.baseline.files.keys()].sort()).toEqual([".gitignore", "linked", "note", "now-ignored", "private-later", "removed", "renamed"]);
    await writeFile(join(first.directory, "note"), "scratch edit");
    expect(await readFile(join(project, "note"), "utf8")).toBe("before");

    await writeFile(join(project, "note"), "edited");
    await writeFile(join(project, ".gitignore"), "now-ignored\n");
    await rm(join(project, "removed"));
    await rename(join(project, "renamed"), join(project, "new-name"));
    await link(join(project, "linked"), join(project, "another-link"));
    await writeFile(join(project, "private-later"), "PASSWORD=fixture-only");
    await writeFile(join(project, "binary"), "now readable");
    const second = await stage();
    expect(second.directory).not.toBe(first.directory);
    expect([...second.baseline.files.keys()].sort()).toEqual([".gitignore", "binary", "hidden", "new-name", "note"]);
    expect(await readFile(join(second.directory, "note"), "utf8")).toBe("edited");
    expect(await readFile(join(second.directory, "hidden"), "utf8")).toBe("previously ignored");
    expect(await readFile(join(first.directory, "note"), "utf8")).toBe("scratch edit");
    expect(second.receipt.omitted).toMatchObject({secretContent: 1, ignored: 1, linked: 2});
  } finally {
    for (const dispose of callbacks) await dispose();
    await rm(root, {recursive: true, force: true});
  }
});

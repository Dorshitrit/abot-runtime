import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import { bindSandboxRequestPaths, resolveSandboxRequest } from "../command-sandbox/request-authority.js";
import { listSandboxReviews } from "../command-sandbox/review/store.js";

test.each(["title=old\nsection=unchanged\nnote=host\n", "title=host\nsection=unchanged\nnote=old\n"])(
  "each command sees the current host file and can replace it without merging or saving a proposal (%#)", async hostEdit => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "abot-command-contents-")));
    onTestFinished(() => rm(root, {recursive: true, force: true}));
    const directory = join(root, "work"), runtimeDirectory = join(root, "runtime"), scratch = join(root, "scratch");
    await Promise.all([directory, runtimeDirectory, scratch].map(path => mkdir(path)));
    const host = {stateDir: join(runtimeDirectory, "command-sandbox"), agentWorkDir: directory, workspaceDir: directory};
    const session = {id: "chat"};
    const {resolver} = await bindSandboxRequestPaths({runtimeDirectory, sessionId: session.id, requestId: "task", session,
      agentWorkDirectory: directory, requestWorkingDirectory: directory, onDispose: callback => onTestFinished(callback)});
    async function stage() {
      const grant = await resolveSandboxRequest(resolver, host.stateDir, ".");
      if (grant.kind !== "project") throw new Error("Expected agent work folder");
      return prepareCommandProject(grant.target, host, scratch, true, grant.signal, grant);
    }

    const file = join(directory, "note.txt");
    const original = "title=old\nsection=unchanged\nnote=old\n";
    await writeFile(file, original);
    expect((await stage()).workspace.baseline.files.get("note.txt")?.text).toBe(original);
    await writeFile(file, hostEdit);
    const command = await stage();
    expect(await readFile(join(command.workspace.directory, "note.txt"), "utf8")).toBe(hostEdit);
    const after = original.replace("title=old", "title=guest");
    const receipt = await command.save([{path: "note.txt", after, executable: false}], new AbortController().signal);
    expect(receipt.appliedFiles).toBe(1);
    expect(receipt.changeSetId).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe(after);
    expect(await listSandboxReviews(host.stateDir)).toEqual([]);
  },
);

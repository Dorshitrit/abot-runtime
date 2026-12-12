import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { fileOutputRootMarkerName } from "../capabilities/file-output-root-identity.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { prepareCommandProject } from "../command-sandbox/project-command.js";
import { bindSandboxRequestPaths, resolveSandboxRequest, type SandboxProjectIdentity } from "../command-sandbox/request-authority.js";
import { saveConversationFiles } from "../command-sandbox/review/conversation-files.js";

test.each(["unchanged", "external-parent", "external-edit"] as const)(
  "a nested sandbox write followed by park and resume (%s)", async state => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "abot-writeback-resume-")));
    onTestFinished(() => rm(root, {force: true, recursive: true}));
    const directory = join(root, "project"), runtimeDirectory = join(root, "runtime"), scratch = join(root, "scratch");
    await Promise.all([directory, runtimeDirectory, scratch].map(path => mkdir(path)));
    const host = {stateDir: join(runtimeDirectory, "command-sandbox"), agentWorkDir: directory, workspaceDir: directory};
    const session = {id: "chat"}, requestId = "task";
    async function bind(restore?: {saved: ReturnType<RequestToolResources["snapshot"]>; project?: SandboxProjectIdentity}) {
      const resources = new RequestToolResources();
      onTestFinished(() => resources.dispose());
      if (restore) resources.restore(restore.saved);
      const {resolver, project} = await bindSandboxRequestPaths({runtimeDirectory, sessionId: session.id, session, requestId,
        agentWorkDirectory: directory, requestWorkingDirectory: directory,
        ...(restore ? {resume: {project: restore.project}} : {}),
        onDispose: resources.onRequestDispose});
      resources.assertRestoredStateClaimed();
      return {project, resources, async stage() {
        const authority = await resolveSandboxRequest(resolver, host.stateDir, ".");
        if (authority.kind !== "project") throw new Error("Expected a project source");
        return prepareCommandProject(authority.target, host, scratch, true, authority.signal, authority);
      }};
    }
    const live = await bind();
    await live.stage();
    if (state === "external-parent") await mkdir(join(directory, "new"));
    const initial = await live.stage();
    const file = "new/deep/note.txt";
    const changes = [{path: file, after: "initial", executable: false}];
    const receipt = await initial.save(changes, new AbortController().signal);
    expect(receipt).toMatchObject({appliedFiles: 1, appliedPaths: new Set([file])});
    if (!("appliedPaths" in receipt)) throw new Error("Expected a writeback receipt");
    await saveConversationFiles(host.stateDir, session.id, requestId, changes, initial.workspace.baseline.files,
      false, live.project, undefined, receipt.appliedPaths);
    // The actual conversation receipt can create a private identity marker after the staging step.
    if (process.platform !== "win32") expect((await lstat(join(directory, fileOutputRootMarkerName))).isFile()).toBe(true);
    const saved = JSON.parse(JSON.stringify(live.resources.snapshot()));
    await live.resources.dispose();
    if (state === "external-edit") await writeFile(join(directory, file), "host edit");
    const rebound = await bind({saved, project: live.project});
    const next = await rebound.stage();
    const current = state === "external-edit" ? "host edit" : "initial";
    expect(await readFile(join(next.workspace.directory, file), "utf8")).toBe(current);
    const result = await next.save([{path: file, after: "continued", executable: false}], new AbortController().signal);
    expect(result).toMatchObject({appliedFiles: 1});
    expect(result.changeSetId).toBeUndefined();
    expect(await readFile(join(directory, file), "utf8")).toBe("continued");
  });

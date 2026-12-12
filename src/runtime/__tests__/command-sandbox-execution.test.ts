import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { digest } from "../command-sandbox/review/contracts.js";
import { readConversationFiles } from "../command-sandbox/review/conversation-files.js";
import { runManagedGuest } from "../command-sandbox/bridge/client.js";
import { getManagedGuestInvocation } from "../command-sandbox/host/readiness.js";
import { bindSandboxRequestPaths } from "../command-sandbox/request-authority.js";
import { runtimeProjectRepository } from "../projects/repository.js";
import { applySandboxReviewFile, listSandboxReviews, readSandboxReview } from "../command-sandbox/review/store.js";
import { createCommandSandbox } from "../command-sandbox/service.js";
import { workspaceLimits } from "../command-sandbox/workspace/contracts.js";
import { stageSandboxWorkspace } from "../command-sandbox/workspace/stage.js";

vi.mock("node:os", async importOriginal => {
  const original = await importOriginal<typeof import("node:os")>();
  return {...original, homedir: vi.fn(original.homedir)};
});
vi.mock("node:fs/promises", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {...original, rm: vi.fn(original.rm)};
});
vi.mock("../command-sandbox/host/readiness.js", () => ({getManagedGuestInvocation: vi.fn()}));
vi.mock("../command-sandbox/bridge/client.js", () => ({runManagedGuest: vi.fn()}));

const roots: string[] = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, {force: true, recursive: true})));
});

async function fixture(projectSelected = true, folder = "project", agentWork = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-isolated-command-")));
  roots.push(root);
  vi.mocked(homedir).mockReturnValue(root);
  const project = join(root, folder), runtimeDir = join(root, "runtime"), stateDir = join(runtimeDir, "command-sandbox");
  await mkdir(project);
  await writeFile(join(project, "main.js"), "original\n");
  await writeFile(join(project, ".env"), "ignored fixture");
  const host = createCommandSandbox({agentWorkDir: project, workspaceDir: project, stateDir});
  vi.mocked(getManagedGuestInvocation).mockResolvedValue({file: "fixture-guest", args: [], env: {}, release: async () => {}});
  const record = {id: "project-1", name: "Demo", directory: project, createdAt: new Date().toISOString()};
  await runtimeProjectRepository(runtimeDir).create(record);
  const {resolver} = await bindSandboxRequestPaths({runtimeDirectory: runtimeDir, sessionId: "session", requestId: "request",
    session: {id: "session", ...(projectSelected ? {project: record} : {})},
    requestWorkingDirectory: project, agentWorkDirectory: agentWork ? project : undefined, assertSessionLive: async () => {}, onDispose: () => {}});
  return {project, stateDir, run: (cwd = ".") => host.start({command: "fixture", cwd, timeoutMs: 30_000}, resolver)};

}

test("an approved command saves eligible edits to the selected Desktop", async () => {
  const {project, run} = await fixture(true, "Desktop");
  await writeFile(join(project, "package.json"), '{"name":"fixture","version":"1.0.0"}');
  await writeFile(join(project, "package-lock.json"), '{"lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}');
  vi.mocked(runManagedGuest).mockImplementation((_launch, inputs, npm) => {
    expect(inputs.baseline.files.has(".env")).toBe(false);
    expect(inputs.directory).not.toBe(project);
    expect(npm?.directory).toBeTruthy();
    return {stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
      completion: Promise.resolve({exitCode: 0, omitted: 0, changes: [{path: "main.js", executable: false, after: "edited\n"}]})};
  });
  const result = await (await run()).completion;
  expect(result.workspace).toMatchObject({includedFiles: 3, excludedInputs: 1});
  expect(result.appliedFiles).toBe(1);
  expect(result.changeSetId).toBeUndefined();
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("edited\n");
});

test("a nonzero command still syncs its completed writes and removals", async () => {
  const {project, stateDir, run} = await fixture();
  vi.mocked(runManagedGuest).mockImplementation((_invocation, _workspace, _npm, request) => {
    expect(request.trackProjectMutations).toBe(true);
    return {stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
      completion: Promise.resolve({exitCode: 1, omitted: 0, changes: [
        {path: "added.txt", after: "partial", executable: false},
        {path: "main.js", after: null, executable: false, removed: true},
      ]})};
  });
  const receipt = await (await run()).completion;
  expect(receipt.exitCode).toBe(1);
  expect(receipt.appliedFiles).toBe(2);
  expect(receipt.workspace?.fileReceiptId).toBeTruthy();
  expect(await listSandboxReviews(stateDir)).toEqual([]);
  await expect(readFile(join(project, "main.js"))).rejects.toMatchObject({code: "ENOENT"});
  expect(await readFile(join(project, "added.txt"), "utf8")).toBe("partial");
});

test("moving a file to an excluded destination never deletes the original", async () => {
  const {project, run} = await fixture();
  vi.mocked(runManagedGuest).mockReturnValueOnce({stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
    completion: Promise.resolve({exitCode: 0, omitted: 1, changes: [{path: "main.js", after: null, executable: false}]})});
  await expect((await run()).completion).rejects.toThrow("sandbox_sync_destination_omitted");
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("original\n");
});

test.each(["project", "agent"])("an empty directory becomes the next command's cwd in the %s folder", async scope => {
  const {project, run, stateDir} = await fixture(scope === "project", "work", scope === "agent");
  vi.mocked(runManagedGuest).mockImplementationOnce((_invocation, _workspace, _npm, request) => {
    expect(request.trackProjectMutations).toBe(true);
    return {stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
      completion: Promise.resolve({exitCode: 0, omitted: 0, changes: [], directories: {created: ["src/empty"], removed: []}})};
  }).mockImplementationOnce((_invocation, workspace, _npm, request) => {
    expect(request.relativeCwd).toBe("src/empty");
    expect(workspace.baseline.directories.has("src/empty")).toBe(true);
    return guestWrite("src/empty/a.txt", "ok");
  });
  const result = await (await run()).completion;
  expect(result.changeSetId).toBeUndefined();
  expect((await (await run("src/empty")).completion).appliedFiles).toBe(1);
  expect(await readFile(join(project, "src/empty/a.txt"), "utf8")).toBe("ok");
  expect(await listSandboxReviews(stateDir)).toEqual([]);
});

test.each([[0, false, 1], [1, false, 0], [0, true, 0]] as const)(
  "renews the Windows idle window after successful execution only (exit %i, timeout %s)", async (exitCode, timedOut, count) => {
    const {run} = await fixture();
    const warm = {renew: vi.fn(), close: vi.fn()};
    const release = vi.fn(async () => {});
    vi.mocked(getManagedGuestInvocation).mockResolvedValue({file: "fixture", args: [], env: {}, openWarm: () => warm, release});
    vi.mocked(runManagedGuest).mockReturnValue({stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
      completion: Promise.resolve({exitCode, ...(timedOut ? {timedOut: true} : {}), omitted: 0, changes: []})});
    expect((await (await run()).completion).exitCode).toBe(exitCode);
    expect(warm.renew).toHaveBeenCalledTimes(count);
    expect(warm.close).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    if (count) expect(warm.renew.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
  },
);

test("unavailable isolation stops before staging or dispatch", async () => {
  const {run, stateDir} = await fixture();
  vi.mocked(getManagedGuestInvocation).mockRejectedValue(new Error("sandbox_guest_unavailable"));
  await expect(run()).rejects.toThrow("sandbox_guest_unavailable");
  expect(runManagedGuest).not.toHaveBeenCalled();
  await expect(readFile(join(stateDir, "staging"))).rejects.toMatchObject({code: "ENOENT"});
});

test("a timeout discards guest changes and leaves the original intact", async () => {
  const {project, run} = await fixture();
  vi.mocked(runManagedGuest).mockReturnValue({stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
    completion: Promise.resolve({exitCode: 124, timedOut: true, omitted: 0,
      changes: [{path: "main.js", executable: false, after: "unfinished\n"}]})});
  expect(await (await run()).completion).toEqual({exitCode: 124, timedOut: true});
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("original\n");
});

test("an approved command writes a regular project edit and a new file without an apply interaction", async () => {
  const {project, stateDir, run} = await fixture();
  vi.mocked(runManagedGuest).mockImplementation((_launch, inputs) => {
    expect(inputs.baseline.files.has(".env")).toBe(false);
    return {stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
      completion: Promise.resolve({exitCode: 0, omitted: 0, changes: [
        {path: "main.js", executable: false, after: "edited\n"}, {path: "new.txt", executable: false, after: "new"}]})};
  });
  const result = await (await run()).completion;
  expect(result.appliedFiles).toBe(2);
  const id = result.workspace?.fileReceiptId;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  const manifest = await readConversationFiles(stateDir, "session", "request", id!);
  expect(manifest?.files).toMatchObject([
    {path: "main.js", operation: "modified", state: "applied", sha256: digest("edited\n")},
    {path: "new.txt", operation: "created", state: "applied", sha256: digest("new")},
  ]);
  if (process.platform !== "win32") expect(manifest?.files[0].fileOutput).toMatchObject({location: "agent_work", relativePath: "main.js", operation: "updated"});
  expect(JSON.stringify(manifest)).not.toContain("edited\\n");
  expect(await readConversationFiles(stateDir, "session", "other-request", id!)).toBeUndefined();
  expect(result.changeSetId).toBeUndefined();
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("edited\n");
  expect(await readFile(join(project, "new.txt"), "utf8")).toBe("new");
  expect(await readFile(join(project, ".env"), "utf8")).toBe("ignored fixture");
  expect(await listSandboxReviews(stateDir)).toEqual([]);
});

function guestWrite(path: string, after: string) {
  return {stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
    completion: Promise.resolve({exitCode: 0, omitted: 0, changes: [{path, after, executable: false}]})};
}

test.each(["Desktop", "demo-repo"])("writes to selected %s while protecting private and oversized inputs", async folder => {
  const {project, stateDir, run} = await fixture(true, folder);
  const large = Buffer.alloc(workspaceLimits.fileBytes + 1, 42);
  await writeFile(join(project, "photo.raw"), large);
  await writeFile(join(project, "notes.txt"), "TOKEN=fixture-only");
  await writeFile(join(project, "credentials.json"), "fixture only");
  await mkdir(join(project, ".ssh"));
  await writeFile(join(project, ".ssh", "note.txt"), "private fixture");

  vi.mocked(runManagedGuest).mockImplementationOnce((_launch, workspace, _npm, execution) => {
    expect(execution.relativeCwd).toBe(".");
    expect(workspace.directory).not.toBe(project);
    expect([...workspace.baseline.files.keys()]).toEqual(["main.js"]);
    expect(workspace.baseline.directories.has(".ssh")).toBe(false);
    return guestWrite("qa.txt", "QA complete");
  });
  const receipt = await (await run()).completion;
  expect(receipt.appliedFiles).toBe(1);
  expect(receipt.changeSetId).toBeUndefined();
  expect(await readFile(join(project, "qa.txt"), "utf8")).toBe("QA complete");
  expect(await listSandboxReviews(stateDir)).toEqual([]);

  for (const target of ["photo.raw", "notes.txt", ".env", ".ssh/note.txt"]) {
    vi.mocked(runManagedGuest).mockReturnValueOnce(guestWrite(target, "ordinary replacement"));
    await expect((await run()).completion).rejects.toThrow(/sandbox_review_(omitted_path|path)/);
  }
  expect((await readFile(join(project, "photo.raw"))).equals(large)).toBe(true);
  expect(await readFile(join(project, "notes.txt"), "utf8")).toBe("TOKEN=fixture-only");
  expect(await readFile(join(project, ".env"), "utf8")).toBe("ignored fixture");
  expect(await readFile(join(project, ".ssh", "note.txt"), "utf8")).toBe("private fixture");
});

test("staging requires an explicit Desktop selection and still rejects a selected Library", async () => {
  const {project, stateDir} = await fixture(true, "Desktop");
  const scratchParent = join(stateDir, "scratch");
  await mkdir(scratchParent, {recursive: true});
  await expect(stageSandboxWorkspace({sourceRoot: project, stateDir, scratchParent, relativeCwd: "."}))
    .rejects.toThrow("sandbox_workspace_broad_root");
  const protectedProject = await fixture(true, "Library");
  await expect(protectedProject.run()).rejects.toThrow("sandbox_workspace_broad_root");
  expect(runManagedGuest).not.toHaveBeenCalled();
});

test("an oversized package manifest still blocks a selected Desktop workspace", async () => {
  const {project, run} = await fixture(true, "Desktop");
  await writeFile(join(project, "package.json"), Buffer.alloc(workspaceLimits.fileBytes + 1, 32));
  await expect(run()).rejects.toThrow("sandbox_workspace_manifest_omitted");
  expect(runManagedGuest).not.toHaveBeenCalled();
});

test("replacing the selected Desktop after binding stops staging before guest dispatch", async () => {
  const {project, run} = await fixture(true, "Desktop");
  const release = vi.fn(async () => {});
  vi.mocked(getManagedGuestInvocation).mockImplementationOnce(async () => {
    await rename(project, project + "-previous");
    await mkdir(project);
    return {file: "fixture-guest", args: [], env: {}, release};
  });
  await expect(run()).rejects.toThrow("sandbox_project_source_changed");
  expect(release).toHaveBeenCalledOnce();
  expect(runManagedGuest).not.toHaveBeenCalled();
});

test.runIf(process.platform === "darwin")("edits a document with extended attributes in place", async () => {
  const {project, stateDir, run} = await fixture(true, "Desktop");
  const path = join(project, "main.js");
  await promisify(execFile)("/usr/bin/xattr", ["-w", "org.abot.test", "fixture", path]);
  vi.mocked(runManagedGuest).mockReturnValueOnce(guestWrite("main.js", "edited"));
  const result = await (await run()).completion;
  expect(result.appliedFiles).toBe(1);
  expect(await readFile(path, "utf8")).toBe("edited");
  expect((await promisify(execFile)("/usr/bin/xattr", ["-p", "org.abot.test", path])).stdout.trim()).toBe("fixture");
  expect(await listSandboxReviews(stateDir)).toEqual([]);
});

test("a new file colliding with an unstaged host file reports failure without creating a proposal", async () => {
  const {project, stateDir, run} = await fixture(true, "Desktop");
  vi.mocked(runManagedGuest).mockImplementationOnce(() => ({...guestWrite("qa.txt", "guest"),
    completion: writeFile(join(project, "qa.txt"), "host").then(() => ({
      exitCode: 0, omitted: 0, changes: [{path: "qa.txt", after: "guest", executable: false}],
    })),
  }));
  await expect((await run()).completion).rejects.toThrow();
  expect(await readFile(join(project, "qa.txt"), "utf8")).toBe("host");
  expect(await listSandboxReviews(stateDir)).toEqual([]);
});

test("a command without a project continues in private session files and offers only export to the user", async () => {
  const {project, stateDir, run} = await fixture(false, "Desktop");
  const change = {path: "src/ui/temporary.js", after: "private output", executable: false};
  vi.mocked(runManagedGuest).mockImplementationOnce((_launch, inputs) => {
    expect(inputs.baseline.files.size).toBe(0);
    return {stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
      completion: Promise.resolve({exitCode: 0, omitted: 0, changes: [change]})};
  });
  const result = await (await run()).completion;
  expect(result.appliedFiles).toBeUndefined();
  expect(result.workspace?.temporary).toBe(true);
  const manifest = await readConversationFiles(stateDir, "session", "request", result.workspace!.fileReceiptId!);
  expect(manifest?.files).toMatchObject([{path: change.path, operation: "created", state: "temporary", fileVersion: expect.any(String), sha256: digest("private output")}]);
  expect((await readSandboxReview(stateDir, result.changeSetId!)).exportOnly).toBe(true);
  await expect(applySandboxReviewFile(stateDir, result.changeSetId!, 0)).rejects.toThrow("sandbox_review_export_only");
  vi.mocked(runManagedGuest).mockImplementationOnce((_launch, inputs, npm, execution) => {
    expect(execution.relativeCwd).toBe("src/ui");
    expect([...inputs.baseline.directories.keys()]).toEqual(["", "src", "src/ui"]);
    expect(inputs.baseline.files.get(change.path)?.text).toBe(change.after);
    expect(npm).toBeUndefined();
    return {stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
      completion: Promise.resolve({exitCode: 0, omitted: 0, changes: []})};
  });
  await (await run("src/ui")).completion;
  await expect(readFile(join(project, change.path))).rejects.toMatchObject({code: "ENOENT"});
});

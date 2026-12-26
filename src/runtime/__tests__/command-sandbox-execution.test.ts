import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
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
import { reserveCommandStaging } from "../command-sandbox/staging-directory.js";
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
  async function bind(sessionId: string, requestId: string, selected = projectSelected, configured = agentWork) {
    const {resolver} = await bindSandboxRequestPaths({runtimeDirectory: runtimeDir, sessionId, requestId,
      session: {id: sessionId, ...(selected ? {project: record} : {})},
      requestWorkingDirectory: project, agentWorkDirectory: configured ? project : undefined, assertSessionLive: async () => {}, onDispose: () => {}});
    return (cwd = ".", command = "fixture") => host.start({command, cwd, timeoutMs: 30_000}, resolver);
  }
  return {project, stateDir, bind, run: await bind("session", "request")};
}

test("independent sessions wait for shared staging capacity and start exactly once per command", async () => {
  const {bind, stateDir} = await fixture(false);
  const runs = await Promise.all(Array.from({length: 4}, (_, i) => bind("session-" + i, "request-" + i)));
  const finish: (() => void)[] = [];
  vi.mocked(runManagedGuest).mockImplementation(() => {
    const completion = new Promise<{exitCode: number; omitted: number; changes: []}>(resolve => {
      finish.push(() => resolve({exitCode: 0, omitted: 0, changes: []}));
    });
    return {stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {}, completion};
  });
  const results = Promise.allSettled(runs.map(async run => (await run()).completion));
  const active = async () => (await readdir(join(stateDir, "staging"))).filter(name => name.startsWith("command-"));
  try {
    await vi.waitFor(() => expect(finish).toHaveLength(2), {timeout: 5000});
    expect(await active()).toHaveLength(2);
    finish[0]!();
    await vi.waitFor(() => expect(finish).toHaveLength(3), {timeout: 5000});
    expect(await active()).toHaveLength(2);
    finish[1]!();
    await vi.waitFor(() => expect(finish).toHaveLength(4), {timeout: 5000});
    expect(await active()).toHaveLength(2);
  } finally {
    for (const release of finish) release();
  }
  expect((await results).map(result => result.status)).toEqual(Array(4).fill("fulfilled"));
  expect(runManagedGuest).toHaveBeenCalledTimes(4);
  expect(await active()).toEqual([]);
}, 20_000);

// Model append in the guest using only the bytes actually staged for this command.
function holdFirstAppend() {
  const inputs: Array<{command: string; before: string}> = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(runManagedGuest).mockImplementation((_launch, workspace, _npm, request) => {
    const before = workspace.baseline.files.get("main.js")?.text ?? "";
    inputs.push({command: request.command, before});
    const child = guestWrite("main.js", before + request.command + "\n");
    if (inputs.length > 1) return child;
    return {...child, completion: gate.then(() => child.completion)};
  });
  return {inputs, release};
}

test("project and agent work sessions on the same folder stage only after the prior writeback", async () => {
  const {run, bind, project, stateDir} = await fixture();
  const otherProjectSession = await bind("other", "request-2");
  const agentWork = await bind("general", "request-3", false, true);
  const guest = holdFirstAppend();
  const first = await run(".", "one");
  const second = await otherProjectSession(".", "two");
  const third = await agentWork(".", "three");
  const active = guest.inputs.length;
  guest.release();
  const results = await Promise.all([first.completion, second.completion, third.completion]);
  expect(active).toBe(1);
  expect(guest.inputs).toEqual([
    {command: "one", before: "original\n"},
    {command: "two", before: "original\none\n"},
    {command: "three", before: "original\none\ntwo\n"},
  ]);
  expect(results.map(result => result.appliedFiles)).toEqual([1, 1, 1]);
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("original\none\ntwo\nthree\n");
  const receipt = await readConversationFiles(stateDir, "other", "request-2", results[1]!.workspace!.fileReceiptId!);
  expect(receipt?.files).toMatchObject([{path: "main.js", sha256: digest("original\none\ntwo\n")}]);
}, 20_000);

test("private commands share a queue only within their own session", async () => {
  const {run, bind} = await fixture(false);
  const other = await bind("other", "request-2");
  const guest = holdFirstAppend();
  const first = await run(".", "one");
  const second = await run(".", "two");
  const independent = await other(".", "other");
  try {
    await vi.waitFor(() => expect(guest.inputs.map(input => input.command)).toEqual(["one", "other"]), {timeout: 5000});
  } finally {
    guest.release();
    await Promise.all([first.completion, second.completion, independent.completion]);
  }
  expect(guest.inputs[1]?.before).toBe("");
  expect(guest.inputs[2]).toEqual({command: "two", before: "one\n"});
}, 15_000);

test.each(["start", "completion"])("a failed guest %s frees the source for the next command", async stage => {
  const {run, project} = await fixture();
  vi.mocked(runManagedGuest).mockImplementationOnce(() => {
    const failure = new Error("fixture guest failure");
    if (stage === "start") throw failure;
    return {...guestWrite("main.js", "discard"), completion: Promise.reject(failure)};
  }).mockImplementationOnce(() => guestWrite("main.js", "next"));
  await expect(run().then(child => child.completion)).rejects.toThrow("fixture guest failure");
  expect((await (await run()).completion).appliedFiles).toBe(1);
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("next");
  expect(runManagedGuest).toHaveBeenCalledTimes(2);
}, 15_000);

test("a cancelled or expired staging wait cannot take a later slot", async () => {
  const {stateDir} = await fixture();
  const owner = new AbortController();
  const first = await reserveCommandStaging(stateDir, owner.signal);
  const second = await reserveCommandStaging(stateDir, owner.signal);
  const cancelled = new AbortController();
  const pending = Promise.allSettled([
    reserveCommandStaging(stateDir, cancelled.signal),
    reserveCommandStaging(stateDir, AbortSignal.timeout(150)),
  ]);
  await new Promise(resolve => setTimeout(resolve, 50));
  cancelled.abort();
  const results = await pending;
  for (const result of results) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(["AbortError", "TimeoutError"]).toContain(result.reason.name);
  }
  await Promise.all([first, second].map(path => rm(path, {recursive: true})));
  expect(await readdir(join(stateDir, "staging"))).toEqual([]);
});

test("a saturated sandbox releases the waiting guest without dispatching a delayed command", async () => {
  const {run, stateDir} = await fixture();
  const release = vi.fn(async () => {});
  vi.mocked(getManagedGuestInvocation).mockResolvedValue({file: "fixture-guest", args: [], env: {}, release});
  const owner = new AbortController();
  const first = await reserveCommandStaging(stateDir, owner.signal);
  const second = await reserveCommandStaging(stateDir, owner.signal);
  await expect(run()).rejects.toThrow("sandbox_preparation_busy");
  expect(release).toHaveBeenCalledOnce();
  await Promise.all([first, second].map(path => rm(path, {recursive: true})));
  expect(runManagedGuest).not.toHaveBeenCalled();
  expect(await readdir(join(stateDir, "staging"))).toEqual([]);
}, 15_000);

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
  expect(result.workspace?.directoriesChanged).toBeUndefined();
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

test("a failed command can identify an oversized input without revealing private names", async () => {
  const {project, run} = await fixture(false, "agent", true);
  const large = "ארכיון רחוב.txt";
  await writeFile(join(project, large), Buffer.alloc(workspaceLimits.fileBytes + 1, 65));
  await writeFile(join(project, "hidden-note.txt"), "TOKEN=private-value");
  await writeFile(join(project, "credentials.json"), "{}");
  vi.mocked(runManagedGuest).mockReturnValueOnce({stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
    completion: Promise.resolve({exitCode: 1, omitted: 0, changes: []})});
  const result = await (await run()).completion;
  expect(result).toMatchObject({exitCode: 1, workspace: {includedFiles: 1, excludedInputs: 4, excludedOutputs: 0,
    exclusions: expect.arrayContaining([
      {stage: "input", reason: "oversized", maxBytes: workspaceLimits.fileBytes, count: 1, paths: [large]},
      {stage: "input", reason: "protected", count: 3},
    ])}});
  expect(JSON.stringify(result)).not.toMatch(/credentials|\.env|hidden-note|private-value|TOKEN/);
});

test.each([
  ["agent work", "binary", 0], ["project", "unsupportedName", 0], ["project", "oversized", 1],
  ["agent work", "protected", 0], ["project", "dependencyTree", 0], ["agent work", undefined, 0],
] as const)("a tracked unlink with an omitted output keeps the entire %s unchanged (%s)", async (source, reason, exitCode) => {
  const {project, run} = await fixture(source === "project", "work", source === "agent work");
  vi.mocked(runManagedGuest).mockReturnValue({stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
    completion: Promise.resolve({exitCode, omitted: 1, changes: [
      {path: "main.js", after: null, executable: false, removed: true as const},
      {path: "extra.txt", after: "unrelated", executable: false},
    ], ...(reason ? {exclusions: [{stage: "export" as const, reason, count: 1}]} : {})})});
  const completion = (await run()).completion;
  await expect(completion).rejects.toMatchObject({message: "sandbox_sync_destination_omitted",
    workspace: {excludedOutputs: 1}});
  await expect(completion).rejects.not.toHaveProperty("workspace.fileReceiptId");
  expect(await readFile(join(project, "main.js"), "utf8")).toBe("original\n");
  await expect(readFile(join(project, "extra.txt"))).rejects.toMatchObject({code: "ENOENT"});
});

test("a verified rename still syncs alongside an unrelated omitted output", async () => {
  const {project, run} = await fixture();
  vi.mocked(runManagedGuest).mockReturnValue({stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
    completion: Promise.resolve({exitCode: 0, omitted: 1, changes: [
      {path: "main.js", after: null, executable: false},
      {path: "renamed.js", after: "original\n", executable: false, renamedFrom: "main.js"},
    ]})});
  expect((await (await run()).completion).appliedFiles).toBe(2);
  expect(await readFile(join(project, "renamed.js"), "utf8")).toBe("original\n");
  await expect(readFile(join(project, "main.js"))).rejects.toMatchObject({code: "ENOENT"});
});

test("moving a file to an excluded destination never deletes the original", async () => {
  const {project, run} = await fixture();
  vi.mocked(runManagedGuest).mockReturnValueOnce({stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
    completion: Promise.resolve({exitCode: 0, omitted: 1, changes: [{path: "main.js", after: null, executable: false}],
      exclusions: [{stage: "export" as const, reason: "unsupportedName" as const, count: 1, paths: ['דו"ח.txt']}]})});
  const completion = (await run()).completion;
  await expect(completion).rejects.toThrow("sandbox_sync_destination_omitted");
  await expect(completion).rejects.toMatchObject({workspace: {excludedOutputs: 1, exclusions: expect.arrayContaining([
    {stage: "export", reason: "unsupportedName", count: 1, paths: ['דו"ח.txt']},
  ])}});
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
  expect(result.workspace?.directoriesChanged).toBe(true);
  expect(result.appliedFiles).toBeUndefined();
  expect(result.changeSetId).toBeUndefined();
  expect((await (await run("src/empty")).completion).appliedFiles).toBe(1);
  expect(await readFile(join(project, "src/empty/a.txt"), "utf8")).toBe("ok");
  expect(await listSandboxReviews(stateDir)).toEqual([]);
});

test("only a completed directory sync confirms a change, even when the guest reports no file writes", async () => {
  const {project, run} = await fixture();
  await mkdir(join(project, "empty"));
  const report = (removed: string[]) => vi.mocked(runManagedGuest).mockReturnValueOnce({
    stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
    completion: Promise.resolve({exitCode: 0, omitted: 0, changes: [], directories: {created: [], removed}}),
  });
  report([]);
  expect((await (await run()).completion).workspace?.directoriesChanged).toBeUndefined();
  report(["empty"]);
  const receipt = await (await run()).completion;
  expect(receipt.workspace?.directoriesChanged).toBe(true);
  expect(receipt.appliedFiles).toBeUndefined();
  expect(await readdir(project)).not.toContain("empty");
  report(["empty"]);
  await expect((await run()).completion).rejects.toThrow("sandbox_review_path");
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
  return {stdout: new PassThrough().end(), stderr: new PassThrough().end(), cancel() {},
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
  vi.mocked(runManagedGuest).mockReturnValueOnce({stdout: new PassThrough(), stderr: new PassThrough(), cancel() {},
    completion: Promise.resolve({exitCode: 0, omitted: 1, changes: [{...change, after: null}]})});
  await expect((await run()).completion).rejects.toThrow("sandbox_sync_destination_omitted");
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

import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import type { PluginCommandSandbox, SandboxCommandResult, SandboxWorkspaceReceipt } from "../../plugin-sdk/index.js";
import { isSandboxRemainingChanges, projectSandboxWriteReceipt } from "../../plugin-sdk/sandbox-write-receipt.js";
import { projectResultSummary } from "../orchestration/capability-adapters/result-content.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { createExecHandlers } from "../../../plugins/exec/source/handlers.js";
import createExecPlugin from "../../../plugins/exec/source/index.js";
import { assertSupportedShell } from "../../../plugins/exec/source/shell-platform.js";
import { spawnExecShell } from "../../../plugins/exec/source/shell-process.js";
import { captureExecFilesystemSnapshot } from "../../../plugins/exec/source/filesystem-observer.js";
import { createExecOutputFixture, disposeExecOutputFixtures } from "./support/exec-output-fixture.js";

vi.mock("../../../plugins/exec/source/shell-platform.js", () => ({ assertSupportedShell: vi.fn() }));
vi.mock("../../../plugins/exec/source/shell-process.js", () => ({ spawnExecShell: vi.fn(), killExecProcessTree: vi.fn() }));
vi.mock("../../../plugins/exec/source/filesystem-observer.js", () => ({ captureExecFilesystemSnapshot: vi.fn(), diffExecFilesystemSnapshots: vi.fn() }));

afterEach(async () => {
  await disposeExecOutputFixtures();
  expect(spawnExecShell).not.toHaveBeenCalled();
  expect(assertSupportedShell).not.toHaveBeenCalled();
  expect(captureExecFilesystemSnapshot).not.toHaveBeenCalled();
});

function sandboxProcess() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolve!: (result: SandboxCommandResult) => void;
  let reject!: (error: Error) => void;
  const completion = new Promise<SandboxCommandResult>((done, fail) => { resolve = done; reject = fail; });
  function finish(result: SandboxCommandResult) {
    stdout.end();
    stderr.end();
    resolve(result);
  }
  return { stdout, stderr, completion, finish, reject, cancel: vi.fn(() => finish({ exitCode: null })) };
}

test("isolated EXEC delegates the lexical cwd and returns staged edits for review", async () => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  const paths = fixture.context.runtimePathResolver;
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start } }, fixture.settings, { runtimePathResolver: paths });
  // Only the trusted service inspects this path, which does not exist on the host.
  const cwd = join(fixture.config.paths.agentWorkDir, "staged-project");
  const result = handlers.exec({ cwd, command: "example" });
  child.finish({ exitCode: 0, changeSetId: "pending-review" });
  expect(await result).toMatchObject({
    ok: true, actions: [], exitCode: 0,
    data: { sandboxed: true, changeSetId: "pending-review" },
  });
  expect((await result).data).not.toHaveProperty("mutationEvidence");
  expect((await result).data).not.toHaveProperty("filesystemObservation");
  expect((await result).change?.content).toContain("pending-review");
  expect((await result).content).not.toContain("pending-review");
  expect(start).toHaveBeenCalledExactlyOnceWith({ command: "example", cwd, timeoutMs: fixture.settings.hardTimeoutMs }, paths);
});

test("isolated EXEC defaults to the request root and leaves explicit guest paths intact", async () => {
  const fixture = await createExecOutputFixture();
  const paths = fixture.context.runtimePathResolver;
  for (const cwd of [undefined, "/work/site", "/work/../other", "./workspace"]) {
    const child = sandboxProcess();
    const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
    const handlers = createExecHandlers({...fixture.context, commandSandbox: {start}}, fixture.settings, {sandboxPathResolver: paths});
    const result = handlers.exec(cwd === undefined ? {command: "pwd"} : {cwd, command: "pwd"});
    child.finish({exitCode: 0});
    await result;
    expect(start).toHaveBeenCalledWith(expect.objectContaining({cwd: cwd ?? "."}), paths);
  }
});

test("a patch-only edit reports download as the sole disposition even with a successful command exit", async () => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start } }, fixture.settings);
  const result = handlers.exec({cwd: ".", command: "edit"});
  child.finish({exitCode: 0, changeSetId: "patch", workspace: {includedFiles: 1, excludedInputs: 0,
    excludedOutputs: 0, remainingChanges: {patchOnly: 1, other: 0}}});
  const receipt = await result;
  expect(receipt.change?.content).toContain("1 file change was not applied to the project and is available only as a downloadable patch.");
  expect(receipt.change?.content).not.toContain("Review the changed files");
  expect(receipt.data).not.toHaveProperty("mutationEvidence");
});

test("an old aggregate or malformed write receipt never categorizes an unknown original as definitely untouched", () => {
  const workspace = {includedFiles: 1, excludedInputs: 0, excludedOutputs: 0};
  const legacy = projectSandboxWriteReceipt({changeSetId: "staged", workspace: {...workspace, remainingChanges: {patchOnly: 0, other: 1}}});
  expect(legacy.change?.content).toContain("status of 1 other change");
  expect(legacy.change?.content).not.toContain("not been applied");
  const counts = {patchOnly: 0, other: 1, unconfirmed: 0};
  for (const paths of [{pending: ["/absolute"]}, {pending: ["../escape"]}, {pending: ["file\nname"]},
    {unconfirmed: ["wrong-count"]}, {pending: ["a", "b", "c"]}, {applied: ["duplicate"], pending: ["duplicate"]}]) {
    expect(isSandboxRemainingChanges({...counts, paths}, 1)).toBe(false);
    const receipt = projectSandboxWriteReceipt({appliedFiles: 1, changeSetId: "staged", workspace: {...workspace, remainingChanges: {...counts, paths}}});
    expect(receipt.change?.content).toContain("host has not confirmed");
    expect(receipt.change?.content).not.toContain("not been applied");
  }
});

test("a silent confirmed project write is a settled mutation without inventing file paths", async () => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start } }, fixture.settings);
  const result = handlers.exec({ cwd: ".", command: "example" });
  child.finish({ exitCode: 0, appliedFiles: 2 });
  const receipt = await result;
  expect(receipt).toMatchObject({ ok: true, exitCode: 0, actions: [],
    data: { sandboxed: true, appliedFiles: 2 }, change: { content: "ABot wrote 2 files to the selected project." } });
  expect(receipt.data).not.toHaveProperty("changeSetId");
  expect(receipt.data).not.toHaveProperty("mutationEvidence");
  expect(receipt).not.toHaveProperty("progress");
  expect(receipt).not.toHaveProperty("producedNewInformation");
  expect(receipt.content).not.toContain("ABot wrote 2 files to the selected project.");
  expect(receipt.change?.content).not.toContain("await user review");
});

test("the SDK accepts legacy workspace receipts and keeps directory changes out of file counts", () => {
  type LegacyWorkspace = Omit<SandboxWorkspaceReceipt, "directoriesChanged">;
  const legacy: LegacyWorkspace = { includedFiles: 3, excludedInputs: 1, excludedOutputs: 0 };
  const current: SandboxWorkspaceReceipt = legacy;
  const updated: SandboxWorkspaceReceipt = { ...current, directoriesChanged: true };
  const olderConsumer: LegacyWorkspace = updated;
  for (const workspace of [current, olderConsumer]) {
    expect(projectSandboxWriteReceipt({ workspace }).data).not.toHaveProperty("appliedFiles");
    expect(projectSandboxWriteReceipt({ workspace, appliedFiles: 2 }).data.appliedFiles).toBe(2);
  }
});

test.each([0, 1])("a directory change survives exec_wait and restore separately from exit status %i", async exitCode => {
  const fixture = await createExecOutputFixture({ yieldAfterMs: 12 });
  const child = sandboxProcess();
  fixture.context.commandSandbox = { start: vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child) };
  const request = fixture.createRequest();
  const initial = await request.handlers.exec({ command: "example" }, request.executionContext);
  const workspace = { includedFiles: 0, excludedInputs: 0, excludedOutputs: 0, directoriesChanged: true as const };
  child.finish({ exitCode, workspace });
  await request.resources.waitForQuiescence();
  const saved = JSON.parse(JSON.stringify(request.resources.snapshot()));
  const malformed = JSON.parse(JSON.stringify(saved, (key, value) => key === "directoriesChanged" ? "yes" : value));
  expect(() => fixture.createRequest(malformed)).toThrow("exec_terminal_snapshot_invalid");
  const restored = fixture.createRequest(saved);
  const receipt = await restored.handlers.exec_wait({
    process_id: initial.data!.processId, cursor: initial.data!.nextCursor,
  }, restored.executionContext);
  expect(receipt).toMatchObject({ ok: exitCode === 0, exitCode, actions: [], data: { sandboxed: true, workspace } });
  expect(receipt.change?.content).toContain("directory changes");
  expect(receipt.data).not.toHaveProperty("appliedFiles");
  if (exitCode) expect(receipt.errorCode).toBe("non_zero_exit");
});

test.each([
  undefined,
  { includedFiles: 0, excludedInputs: 0, excludedOutputs: 0 },
  { includedFiles: 0, excludedInputs: 0, excludedOutputs: 0, temporary: true, directoriesChanged: true },
] as const)("silent success without confirmed host changes remains inconclusive (%j)", async workspace => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start: async () => child } }, fixture.settings);
  const result = handlers.exec({ command: "example" });
  child.finish({ exitCode: 0, workspace });
  const receipt = await result;
  expect(receipt).toMatchObject({
    ok: false, errorCode: "no_observable_result", exitCode: 0,
    data: { processStatus: "completed", outputBounds: { rendered: { returnedChars: receipt.content.length } } },
  });
  expect(receipt.content).not.toMatch(/^(Exit code|Process status):/m);
  expect(receipt.data).not.toHaveProperty("appliedFiles");
  expect(receipt.data).not.toHaveProperty("workspace.directoriesChanged");
  expect(receipt.change?.content ?? "").not.toContain("directory changes");
});

test("output delivery failure preserves confirmed writes and pending review without rerunning", async () => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  fixture.context.commandSandbox = { start };
  const request = fixture.createRequest();
  const run = request.handlers.exec({ cwd: ".", command: "example" }, request.executionContext);
  child.stdout.write("x".repeat(300_000));
  child.finish({ exitCode: 0, appliedFiles: 1, changeSetId: "remaining" });
  const result = await run;
  expect(result).toMatchObject({ ok: false, errorCode: "exec_output_delivery_pending", data: {
    appliedFiles: 1, changeSetId: "remaining", outputDelivery: "pending" } });
  expect(result.change?.content).toContain("ABot wrote 1 file to the selected project.");
  expect(start).toHaveBeenCalledOnce();
});

test.each([0, 1])("temporary files survive wait/restore as exports on a completed exit %i", async exitCode => {
  const fixture = await createExecOutputFixture({ yieldAfterMs: 12 });
  const child = sandboxProcess();
  fixture.context.commandSandbox = { start: vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child) };
  const request = fixture.createRequest();
  const result = await request.handlers.exec({ cwd: ".", command: "example" }, request.executionContext);
  const temporary = { temporary: true as const, includedFiles: 1, excludedInputs: 0, excludedOutputs: 0 };
  child.finish({ exitCode, workspace: temporary, changeSetId: "download-snapshot", appliedFiles: 99 });
  await request.resources.waitForQuiescence();
  const saved = JSON.parse(JSON.stringify(request.resources.snapshot()));
  expect(JSON.stringify(saved)).not.toContain("appliedFiles");
  const restored = fixture.createRequest(saved);
  const receipt = await restored.handlers.exec_wait({ process_id: result.data!.processId, cursor: result.data!.nextCursor }, restored.executionContext);
  expect(receipt).toMatchObject({ ok: exitCode === 0, exitCode, actions: [],
    data: { changeSetId: "download-snapshot", workspace: temporary } });
  if (exitCode !== 0) expect(receipt.errorCode).toBe("non_zero_exit");
  expect(receipt.change?.content).toContain("download-snapshot");
  expect(receipt.content).not.toContain("download-snapshot");
  expect(receipt.change?.content).not.toContain("await user review");
  expect(receipt.data).not.toHaveProperty("appliedFiles");
  expect(receipt.data).not.toHaveProperty("mutationEvidence");
});

test("a timeout in a temporary workspace has no completion or download claim", async () => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start: async () => child } }, fixture.settings);
  const result = handlers.exec({ cwd: ".", command: "example" });
  child.finish({ exitCode: null, timedOut: true });
  const receipt = await result;
  expect(receipt).toMatchObject({ ok: false, errorCode: "exec_hard_timeout" });
  expect(receipt.content).not.toContain("Files were saved");
  expect(receipt.change).toBeUndefined();
  expect(receipt.data).not.toHaveProperty("changeSetId");
  expect(receipt.data).not.toHaveProperty("mutationEvidence");
});

test("saturated command staging reports busy without retrying or falling back to the host", async () => {
  const fixture = await createExecOutputFixture();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockRejectedValue(new Error("sandbox_preparation_busy"));
  const handlers = createExecHandlers({...fixture.context, commandSandbox: {start}}, fixture.settings);
  const result = await handlers.exec({cwd: ".", command: "example"});
  expect(result).toMatchObject({ok: false, errorCode: "exec_sandbox_busy"});
  expect(start).toHaveBeenCalledOnce();
});

test("unavailable sandbox cwd gives a safe correction without retrying or changing directories", async () => {
  const fixture = await createExecOutputFixture();
  const start = vi.fn<PluginCommandSandbox["start"]>()
    .mockRejectedValue(new Error("sandbox_workspace_cwd_unavailable"));
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start } }, fixture.settings);
  const result = await handlers.exec({ cwd: "new-folder", command: "mkdir new-folder" });
  expect(result).toMatchObject({ ok: false, errorCode: "exec_cwd_inaccessible" });
  expect(result.content).toMatch(/did not start.*cwd.*existing parent/iu);
  expect(result).not.toHaveProperty("exitCode");
  expect(JSON.stringify(result)).not.toContain("sandbox_workspace_cwd_unavailable");
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][0].cwd).toMatch(/new-folder$/u);
});

test("sandbox startup and completion failures omit backend diagnostics and do not retry", async () => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>()
    .mockRejectedValueOnce(new Error("private backend diagnostic"))
    .mockResolvedValueOnce(child);
  const handlers = createExecHandlers({ ...fixture.context, commandSandbox: { start } }, fixture.settings);
  const params = { cwd: ".", command: "example" };
  const launch = await handlers.exec(params);
  expect(launch.errorCode).toBe("exec_sandbox_start_failed");
  const finishing = handlers.exec(params);
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  child.stdout.end();
  child.stderr.end();
  child.reject(Object.assign(new Error("private backend diagnostic"), {
    workspace: {includedFiles: 1, excludedInputs: 0, excludedOutputs: 1},
  }));
  const result = await finishing;
  expect(result.errorCode).toBe("exec_sandbox_failed");
  expect(result.error).not.toContain("withheld");
  expect(result.data).not.toHaveProperty("workspace");
  expect(JSON.stringify([launch, result])).not.toContain("private backend diagnostic");
  expect(start).toHaveBeenCalledTimes(2);
});

const oversizedInput = {
  stage: "input", reason: "oversized", count: 1, paths: ["ארכיון.txt"], maxBytes: 2 * 1024 * 1024,
} as const;
const unsupportedOutput = {
  stage: "export", reason: "unsupportedName", count: 1, paths: ['דו"ח.txt'],
} as const;

test.each([0, 1])("EXEC distinguishes input and export exclusions from shell exit %i", async exitCode => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const handlers = createExecHandlers({...fixture.context, commandSandbox: {start: async () => child}}, fixture.settings);
  const workspace = {includedFiles: 1, excludedInputs: 3, excludedOutputs: 1,
    exclusions: [oversizedInput, {stage: "input", reason: "protected", count: 2}, unsupportedOutput]} as const;
  const run = handlers.exec({command: "example"});
  child.stderr.end("shell output");
  child.finish({exitCode, workspace});
  const result = await run;
  expect(result).toMatchObject({ok: exitCode === 0, exitCode, stderr: "shell output", data: {workspace}});
  expect(result.content).toContain("3 at input and 1 at export");
  expect(result.content).toMatch(/copy.*2 MiB.*ארכיון\.txt/iu);
  expect(result.content).toMatch(/2 protected/iu);
  expect(result.content).toMatch(/export.*unsupported.*name/iu);
  expect(result.content).toContain(JSON.stringify(unsupportedOutput.paths[0]));
  expect(result.content).not.toContain("withheld");
  if (exitCode) {
    expect(result.errorCode).toBe("non_zero_exit");
    const normalized = normalizeCapabilityAdapterResult({kind: "registered_tool_execution_result_v1",
      authority: "registered_plugin", status: "executed", result: {...result, tool: "exec"}});
    if (!normalized.ok) throw new Error(normalized.code);
    expect(projectResultSummary({exactResult: normalized.value})).toMatch(/2 MiB.*ארכיון\.txt/iu);
  }
});

const binaryOutput = {stage: "export", reason: "binary", count: 1, paths: ["note.txt.gz"]} as const;
test.each([false, true].flatMap(restore => [unsupportedOutput, binaryOutput].map(output => ({restore, output}))))(
"a blocked $output.reason export reports only safe writeback facts (restored exec_wait: $restore)", async ({restore, output}) => {
  const fixture = await createExecOutputFixture({yieldAfterMs: restore ? 12 : 5000});
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  fixture.context.commandSandbox = {start};
  const request = fixture.createRequest();
  const run = request.handlers.exec({command: "rename"}, request.executionContext);
  const running = restore ? await run : undefined;
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  const workspace = {includedFiles: 1, excludedInputs: 1, excludedOutputs: 1, exclusions: [oversizedInput, output]};
  child.stdout.end("renamed in sandbox");
  child.stderr.end();
  child.reject(Object.assign(new Error("sandbox_sync_destination_omitted"), {
    workspace: {...workspace, directoriesChanged: true, fileReceiptId: "internal-id", debug: "internal-id"},
    changeSetId: "internal-id", appliedFiles: 1, cause: "internal-id",
  }));
  await request.resources.waitForQuiescence();
  const saved = JSON.parse(JSON.stringify(request.resources.snapshot()));
  expect(JSON.stringify(saved)).not.toMatch(/internal-id|sandbox_sync_destination_omitted/u);
  const restored = restore ? fixture.createRequest(saved) : undefined;
  const result = restored ? await restored.handlers.exec_wait({
    process_id: running!.data!.processId, cursor: running!.data!.nextCursor,
  }, restored.executionContext) : await run;
  expect(result).toMatchObject({ok: false, exitCode: -1, stdout: "renamed in sandbox", errorCode: "exec_sandbox_failed",
    data: {processStatus: "sandbox_failed", workspace}});
  expect(result.change).toBeUndefined();
  expect(result.data).not.toHaveProperty("appliedFiles");
  expect(result.data).not.toHaveProperty("eventMeta");
  expect(JSON.stringify(result)).not.toMatch(/internal-id|sandbox_sync_destination_omitted/u);
  for (const text of [result.error, result.content]) {
    expect(text).toMatch(/withheld.*writeback/iu);
    expect(text).toContain("No changes were applied");
    expect(text).toMatch(output === binaryOutput ? /export.*binary/iu : /export.*unsupported.*name/iu);
    expect(text).toContain(JSON.stringify(output.paths[0]));
  }
  expect(start).toHaveBeenCalledOnce();
  if (restore) {
    const corrupt = JSON.parse(JSON.stringify(saved).replace("ארכיון.txt", "../unsafe.txt"));
    expect(() => fixture.createRequest(corrupt)).toThrow("exec_terminal_snapshot_invalid");
  }
});

test.each([undefined, {includedFiles: 1, excludedInputs: 0, excludedOutputs: 1,
  exclusions: [{...unsupportedOutput, paths: ["../unsafe"]}]}])(
"a withheld write needs no diagnostic details and never echoes unsafe examples (%j)", async workspace => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  const handlers = createExecHandlers({...fixture.context, commandSandbox: {start}}, fixture.settings);
  const run = handlers.exec({command: "example"});
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  child.stdout.end();
  child.stderr.end();
  child.reject(Object.assign(new Error("sandbox_sync_destination_omitted"), {workspace}));
  const result = await run;
  expect(result).toMatchObject({ok: false, errorCode: "exec_sandbox_failed", exitCode: -1});
  expect(result.error).toMatch(/withheld.*writeback/iu);
  if (!workspace) expect(result.data).not.toHaveProperty("workspace");
  expect(JSON.stringify(result)).not.toMatch(/unsafe|unsupported|sandbox_sync_destination_omitted/u);
});

test.each([undefined, oversizedInput, {...oversizedInput, paths: ["/private/path"]}])(
"a workspace file limit prevents startup without speculative details (%j)", async exclusion => {
  const fixture = await createExecOutputFixture();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockRejectedValue(
    Object.assign(new Error("sandbox_workspace_file_limit"), {exclusion, cause: "private"}),
  );
  const handlers = createExecHandlers({...fixture.context, commandSandbox: {start}}, fixture.settings);
  const result = await handlers.exec({command: "example"});
  expect(result).toMatchObject({ok: false, errorCode: "exec_sandbox_start_failed"});
  expect(result).not.toHaveProperty("exitCode");
  expect(result.content).toMatch(/did not start/iu);
  expect(result.error).toMatch(exclusion === oversizedInput ? /2 MiB.*ארכיון\.txt/iu : /file count or size limit/iu);
  expect(JSON.stringify(result)).not.toMatch(/private|sandbox_workspace_file_limit/u);
  expect(start).toHaveBeenCalledOnce();
});

test.each([{ exitCode: 1, appliedFiles: undefined }, { exitCode: 0, appliedFiles: 3 }])(
  "exec_wait restores exact output, review ID and optional writes ($exitCode)", async ({ exitCode, appliedFiles }) => {
  const fixture = await createExecOutputFixture({ yieldAfterMs: 15 });
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  fixture.context.commandSandbox = { start };
  const request = fixture.createRequest();
  child.stdout.write("first\n");
  const result = await request.handlers.exec({ cwd: ".", command: "example" }, request.executionContext);
  expect(result).toMatchObject({ errorCode: "exec_process_running", stdout: "first\n" });
  child.stdout.write("last\n");
  child.stderr.write("warning\n");
  const workspace = appliedFiles ? {includedFiles: 6, excludedInputs: 0, excludedOutputs: 0,
    remainingChanges: {patchOnly: 2, other: 1, unconfirmed: 1, paths: {applied: ["saved.txt"], "patch-only": ["protected.txt"], unconfirmed: ["uncertain.txt"]}}} : undefined;
  child.finish({ exitCode, appliedFiles, workspace, changeSetId: "pending-review" });
  await request.resources.waitForQuiescence();
  const saved = JSON.parse(JSON.stringify(request.resources.snapshot()));
  const restored = fixture.createRequest(saved);
  const waited = await restored.handlers.exec_wait({
    process_id: result.data!.processId, cursor: result.data!.nextCursor,
  }, restored.executionContext);
  expect(waited).toMatchObject({
    ...(exitCode ? { ok: false, errorCode: "non_zero_exit" } : { ok: true }), stdout: "last\n", stderr: "warning\n",
    data: { sandboxed: true, changeSetId: "pending-review", ...(appliedFiles ? { appliedFiles } : {}) },
  });
  expect(waited.data?.eventMeta).toMatchObject({sandboxFiles: {source: "local", changeSetId: "pending-review"}});
  if (appliedFiles) {
    expect(waited.change?.content).toContain("ABot wrote 3 files");
    expect(waited.change?.content).toContain("2 file changes were not applied");
    expect(waited.change?.content).toContain('("protected.txt", others in the file panel)');
    expect(waited.change?.content).toContain('The host could not confirm the write outcome for 1 file change ("uncertain.txt")');
    expect(waited.change?.content).toContain('("saved.txt", others in the file panel)');
    expect(waited.data?.workspace).toEqual(workspace);
  } else {
    expect(waited.change?.content).toContain("Review the changed files");
    expect(waited.data).not.toHaveProperty("appliedFiles");
  }
  delete fixture.context.commandSandbox;
  expect(() => fixture.createRequest(saved)).toThrow("exec_terminal_isolation_changed");
  expect(start).toHaveBeenCalledTimes(1);
});

test.each(["cancel", "idle_timeout", "hard_timeout"] as const)("preserves %s and stops the sandbox child", async (ending) => {
  const fixture = await createExecOutputFixture({
    timeoutMs: ending === "hard_timeout" ? 45 : 5000,
    idleTimeoutMs: ending === "idle_timeout" ? 45 : 5000,
    yieldAfterMs: ending === "cancel" ? 10 : 5000,
  });
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  fixture.context.commandSandbox = { start };
  const request = fixture.createRequest();
  let result = await request.handlers.exec({ cwd: ".", command: "example" }, request.executionContext);
  if (ending === "cancel") {
    expect(result.errorCode).toBe("exec_process_running");
    result = await request.handlers.exec_cancel({ process_id: result.data!.processId }, request.executionContext);
    expect(result).toMatchObject({ ok: true, exitCode: 130 });
  } else {
    expect(result).toMatchObject({ ok: false, errorCode: `exec_${ending}`, exitCode: 124 });
  }
  expect(child.cancel).toHaveBeenCalledTimes(1);
});

test("the trusted sandbox selection binds approvals while preserving prior native identities", async () => {
  const fixture = await createExecOutputFixture();
  const call = { tool: "exec", params: { command: "example", cwd: "." } };
  expect(createExecPlugin(fixture.context).adapters?.exec?.executionBinding).toBeUndefined();
  const isolated = createExecPlugin({ ...fixture.context, commandSandbox: { start: vi.fn() } });
  const binding = isolated.adapters!.exec!.executionBinding!;
  expect(await binding(call, { toolPermissionMode: "full_access" })).toMatchObject({
    identity: "exec:command-sandbox:v1", metadata: { commandSandbox: true },
  });
});

test.each([
  [{ exitCode: 124, timedOut: true }, "exec_hard_timeout"],
  [{ exitCode: 124 }, "non_zero_exit"],
] as const)("distinguishes service timeouts from an ordinary exit 124", async (outcome, errorCode) => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  fixture.context.commandSandbox = { start };
  const request = fixture.createRequest();
  const result = request.handlers.exec({ cwd: ".", command: "example" }, request.executionContext);
  child.finish(outcome);
  expect(await result).toMatchObject({ ok: false, exitCode: 124, errorCode });
});

test.each([false, true])("forwards caller cancellation and stops an active command (request resources: %s)", async withResources => {
  const fixture = await createExecOutputFixture();
  const child = sandboxProcess();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockResolvedValue(child);
  fixture.context.commandSandbox = { start };
  const request = withResources ? fixture.createRequest() : undefined;
  const handlers = request?.handlers ?? createExecHandlers(fixture.context, fixture.settings);
  const controller = new AbortController();
  const result = handlers.exec({ cwd: ".", command: "example" }, {
    ...request?.executionContext, abortSignal: controller.signal,
  });
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  const signal = start.mock.calls[0]?.[0].signal;
  if (!withResources) expect(signal).toBe(controller.signal);
  expect(signal?.aborted).toBe(false);
  controller.abort();
  expect(signal?.aborted).toBe(true);
  expect(signal?.reason).toBe(controller.signal.reason);
  expect(await result).toMatchObject({ ok: false, errorCode: "exec_aborted", exitCode: 130 });
  expect(child.cancel).toHaveBeenCalledTimes(1);
});

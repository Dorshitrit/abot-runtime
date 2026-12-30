import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import type { PluginCommandSandbox, RuntimePluginLoadContext, SandboxCommandResult } from "../../plugin-sdk/index.js";
import { createLocalSystemCommandOutput } from "../../../plugins/system/source/local-command-output.js";
import { createSystemHandlers } from "../../computer-access/handlers.js";
import { CompanionCommandOutput } from "../../computer-access/companion/command-output.js";
import { readSystemOutputTransfer } from "../../computer-access/companion/command-output-protocol.js";
import { systemResultProtection } from "../../../plugins/system/source/security/system-results.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";

const roots: string[] = [];
const host = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
const params = { command: "demo", cwd: ".", target: host };
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "abot-system-sandbox-test-"));
  roots.push(root);
  return root;
}
function resultProcess(result: SandboxCommandResult = { exitCode: 0, changeSetId: "stage-1" }) {
  return { stdout: Readable.from(["command output"]), stderr: Readable.from(["diagnostics"]),
    completion: Promise.resolve(result), cancel: vi.fn() };
}
async function local(start: PluginCommandSandbox["start"]) {
  const stateDir = await directory();
  const paths = createRuntimeToolPathResolver({ agentWorkDir: stateDir, workspaceDir: stateDir });
  const output = createLocalSystemCommandOutput({ stateDir, config: {}, commandSandbox: { start }, runtimePathResolver: paths } as RuntimePluginLoadContext);
  const hostRun = vi.fn(async () => { throw new Error("Unexpected native execution"); });
  const nativeTarget = vi.fn(async () => { throw new Error("Unexpected native shell probe"); });
  const handlers = createSystemHandlers(hostRun, nativeTarget, output, systemResultProtection);
  return { command: handlers.system_command!, nativeTarget, hostRun, paths, stateDir };
}

test.each([
  { stdout: "first stdout line\n" + "א".repeat(2_100), stderr: "first stderr line\n🚀", exitCode: 7 },
  { stdout: "", stderr: "", exitCode: 0 },
])("local command output is stored once, with field lengths in the receipt (exit $exitCode)", async ({stdout, stderr, exitCode}) => {
  const f = await local(async () => ({
    ...resultProcess({ exitCode }), stdout: Readable.from([stdout]), stderr: Readable.from([stderr]),
  }));
  const result = await f.command(params);
  expect(result).toMatchObject({ ok: exitCode === 0, exitCode, stdout, stderr,
    data: { summaryOmittedChars: { stdout: stdout.length, stderr: stderr.length }, outputTruncated: false,
      outputCapture: { complete: true, stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr) } } });
  if (exitCode) expect(result.errorCode).toBe("system_command_failed");
  expect(result.content).not.toContain("first stdout line");
  expect(result.content).not.toContain("first stderr line");
  expect(result.content).toMatch(new RegExp(`stdout[^0-9]*${stdout.length}\\b`, "i"));
  expect(result.content).toMatch(new RegExp(`stderr[^0-9]*${stderr.length}\\b`, "i"));
});

test("a local sandboxed command bypasses the host shell, host cwd check and elevation, retains streams and the staged result", async () => {
  const start = vi.fn<PluginCommandSandbox["start"]>(async () => resultProcess({ exitCode: 0, appliedFiles: 1, changeSetId: "stage-1" }));
  const f = await local(start);
  const receipt = await f.command({ ...params, cwd: "project-subdirectory", timeout_ms: 2500 }, { runtimePathResolver: f.paths });
  expect(receipt).toMatchObject({ ok: true, stdout: "command output", stderr: "diagnostics", exitCode: 0,
    data: { appliedFiles: 1, changeSetId: "stage-1", outputCapture: { complete: true, stdoutBytes: 14 } } });
  expect(receipt.content).not.toContain(receipt.stdout!);
  expect(receipt.content).not.toContain(receipt.stderr!);
  expect(receipt.change?.content).toContain("ABot wrote 1 file");
  expect(receipt.content).not.toContain("ABot wrote 1 file");
  expect(receipt.data?.eventMeta).toMatchObject({sandboxFiles: {source: "local", changeSetId: "stage-1"}});
  expect(start).toHaveBeenCalledWith(expect.objectContaining({ command: "demo", cwd: "project-subdirectory", timeoutMs: 2500 }), f.paths);
  const capture = receipt.data!.outputCapture as { id: string };
  const stored = JSON.parse(await readFile(join(f.stateDir, "command-output", capture.id, "receipt.json"), "utf8"));
  expect(stored).toMatchObject({ appliedFiles: 1, changeSetId: "stage-1", complete: true });
  const denied = await f.command({ ...params, elevated: true });
  expect(denied).toMatchObject({ ok: false, errorCode: "system_sandbox_elevation_denied" });
  expect(f.hostRun).not.toHaveBeenCalled();
  expect(f.nativeTarget).not.toHaveBeenCalled();
  expect(start).toHaveBeenCalledOnce();
});

test("SYSTEM reports an untouched original separately from an unconfirmed write on exit zero", async () => {
  const workspace = {includedFiles: 2, excludedInputs: 0, excludedOutputs: 0, remainingChanges: {patchOnly: 0, other: 2, unconfirmed: 1,
    paths: {pending: ["stale.txt"], unconfirmed: ["maybe.txt"]}}};
  const f = await local(async () => resultProcess({exitCode: 0, changeSetId: "review", workspace}));
  const receipt = await f.command(params);
  expect(receipt.change?.content).toContain('awaiting review and has not been applied to the project ("stale.txt")');
  expect(receipt.change?.content).toContain('could not confirm the write outcome for 1 file change ("maybe.txt")');
  expect(receipt.data).not.toHaveProperty("mutationEvidence");
});

test.each([
  ["sandbox_sync_original_changed", "changed while the command ran"],
  ["sandbox_sync_checkpoint_limit", "1 MiB per file or 16 MiB per command"],
  ["sandbox_sync_checkpoint_unavailable", "could not save a complete restore point"],
  ["sandbox_sync_publication_changed", "earlier changes"],
] as const)("SYSTEM reports the safe work folder failure for %s", async (code, reason) => {
  const f = await local(async () => {
    const child = resultProcess();
    const completion = new Promise<never>((_, reject) => child.stderr.once("end", () =>
      reject(new Error(code, {cause: "private path"}))));
    return {...child, completion};
  });
  const receipt = await f.command(params);
  expect(receipt).toMatchObject({ok: false, errorCode: "system_output_failed", stdout: "command output", stderr: "diagnostics",
    data: {processStatus: "output_failed", outputCapture: {complete: true}}});
  for (const text of [receipt.content, receipt.error]) expect(text).toContain(reason);
  expect(receipt.change).toBeUndefined();
  expect(JSON.stringify(receipt)).not.toMatch(/private path|sandbox_sync_/u);
  expect(f.hostRun).not.toHaveBeenCalled();
});

test("SYSTEM keeps the write receipt when the output does not fit delivery", async () => {
  const start = vi.fn<PluginCommandSandbox["start"]>(async () => ({
    ...resultProcess({ exitCode: 0, appliedFiles: 2 }), stdout: Readable.from(["x".repeat(300_000)]),
  }));
  const f = await local(start);
  const result = await f.command(params);
  expect(result).toMatchObject({ ok: false, errorCode: "system_output_delivery_pending",
    data: { appliedFiles: 2, outputDelivery: "pending" } });
  expect(result.change?.content).toContain("ABot wrote 2 files to the selected project.");
  expect(result.data).not.toHaveProperty("changeSetId");
  expect(start).toHaveBeenCalledOnce();
});

test("SYSTEM retains the temporary snapshot as downloadable files without claiming project writes", async () => {
  const workspace = { temporary: true as const, includedFiles: 0, excludedInputs: 0, excludedOutputs: 0 };
  const start = vi.fn<PluginCommandSandbox["start"]>(async () => resultProcess({
    exitCode: 1, appliedFiles: 5, changeSetId: "download-snapshot", workspace,
  }));
  const f = await local(start);
  const result = await f.command(params);
  expect(result).toMatchObject({ ok: false, exitCode: 1, errorCode: "system_command_failed", data: { changeSetId: "download-snapshot", workspace } });
  expect(result.data).not.toHaveProperty("mutationEvidence");
  expect(result.data).not.toHaveProperty("appliedFiles");
  const { id } = result.data!.outputCapture as { id: string };
  const stored = JSON.parse(await readFile(join(f.stateDir, "command-output", id, "receipt.json"), "utf8"));
  expect(stored).toMatchObject({ exitCode: 1, changeSetId: "download-snapshot", workspace });
  expect(stored).not.toHaveProperty("appliedFiles");
});

test.each([
  ["binary", "note.txt.gz", "binary file"],
  ["unsupportedName", 'דו"ח.txt', "unsupported name"],
  ["protected", "hidden.txt", "protected entry"],
  ["oversized", "../unsafe.txt", "size limit"],
] as const)("SYSTEM explains a withheld %s export without treating sandbox stdout as a write", async (reason, path, label) => {
  const workspace = {includedFiles: 1, excludedInputs: 0, excludedOutputs: 1, fileReceiptId: "internal-id",
    directoriesChanged: true, exclusions: [{stage: "export", reason, count: 1, paths: [path], extra: "internal-id"}]};
  const f = await local(async () => {
    const child = resultProcess();
    // The guest drains its streams before the host attempts writeback.
    const completion = new Promise<never>((_, reject) => child.stderr.once("end", () =>
      reject(Object.assign(new Error("sandbox_sync_destination_omitted"), {workspace}))));
    return {...child, completion};
  });
  const receipt = await f.command(params);
  expect(receipt).toMatchObject({ok: false, errorCode: "system_output_failed", stdout: "command output", stderr: "diagnostics",
    data: {processStatus: "output_failed", outputCapture: {complete: true}}});
  for (const text of [receipt.content, receipt.error]) {
    expect(text).toContain("could not export");
    expect(text).toContain(label);
    if (reason === "binary" || reason === "unsupportedName") expect(text).toContain(JSON.stringify(path));
  }
  expect(receipt.change).toBeUndefined();
  expect(JSON.stringify(receipt)).not.toMatch(/internal-id|hidden\.txt|unsafe\.txt|sandbox_sync_destination_omitted|appliedFiles/);
  expect(f.hostRun).not.toHaveBeenCalled();
});

test("an unrelated SYSTEM failure cannot present an attached workspace as a blocked export", async () => {
  const f = await local(async () => {
    const child = resultProcess();
    const workspace = {includedFiles: 1, excludedInputs: 0, excludedOutputs: 1,
      exclusions: [{stage: "export", reason: "binary", count: 1, paths: ["unknown.gz"]}]};
    const completion = new Promise<never>((_, reject) => child.stderr.once("end", () =>
      reject(Object.assign(new Error("other_failure"), {workspace}))));
    return {...child, completion};
  });
  const receipt = await f.command(params);
  expect(receipt).toMatchObject({ok: false, errorCode: "system_output_failed"});
  expect(JSON.stringify(receipt)).not.toMatch(/could not export|unknown\.gz|other_failure/);
});

test("a backend timeout preserves the receipt and unavailable isolation never calls the native runner", async () => {
  const start = vi.fn<PluginCommandSandbox["start"]>()
    .mockResolvedValueOnce(resultProcess({ exitCode: null, timedOut: true }))
    .mockRejectedValueOnce(new Error("sandbox_backend_unavailable"));
  const f = await local(start);
  expect(await f.command(params)).toMatchObject({ ok: false, errorCode: "system_timeout", data: { processStatus: "timeout" } });
  expect(await f.command(params)).toMatchObject({ ok: false, errorCode: "sandbox_backend_unavailable" });
  expect(f.hostRun).not.toHaveBeenCalled();
});

test("cancels the sandbox child on request abort and waits for its termination", async () => {
  const controller = new AbortController();
  let stopped!: (result: SandboxCommandResult) => void;
  const child = { ...resultProcess(), completion: new Promise<SandboxCommandResult>(r => { stopped = r; }),
    cancel: vi.fn(() => stopped({ exitCode: null })) };
  const start = vi.fn<PluginCommandSandbox["start"]>(async () => child);
  const f = await local(start);
  expect(await f.command(params, { abortSignal: AbortSignal.abort() })).toMatchObject({ ok: false, errorCode: "system_aborted" });
  expect(start).not.toHaveBeenCalled();
  const receipt = f.command(params, { abortSignal: controller.signal });
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  controller.abort();
  expect(await receipt).toMatchObject({ ok: false, errorCode: "system_aborted", data: { processStatus: "aborted" } });
  expect(child.cancel).toHaveBeenCalledOnce();
});

test("Companion admits only the empty workspace, keeps its protected transfer, and refuses missing authority", async () => {
  const root = await directory();
  const start = vi.fn<PluginCommandSandbox["start"]>(async () => resultProcess());
  const companion = new CompanionCommandOutput(root, { start });
  const { system_command_sandbox_capture: capture, system_command_output: read } = companion.handlers();
  try {
    expect(await capture!({ ...params, cwd: root })).toMatchObject({ ok: false, errorCode: "system_sandbox_workspace_unavailable" });
    expect(await capture!({ ...params, elevated: true })).toMatchObject({ ok: false, errorCode: "system_sandbox_elevation_denied" });
    expect(start).not.toHaveBeenCalled();
    const receipt = await capture!(params);
    expect(receipt).toMatchObject({ ok: true, data: { changeSetId: "stage-1" } });
    expect(receipt.data).not.toHaveProperty("appliedFiles");
    expect(receipt.data).not.toHaveProperty("mutationEvidence");
    const transfer = readSystemOutputTransfer(receipt.data!.outputTransfer);
    const stored = JSON.parse(await readFile(join(root, "command-output", transfer.id, "receipt.json"), "utf8"));
    expect(stored).toMatchObject({ stdoutSha256: transfer.stdoutSha256, stderrSha256: transfer.stderrSha256 });
    const chunk = await read!({ captureId: transfer.id, stream: "stdout", offset: 0 });
    expect(Buffer.from(chunk.data!.bytes as string, "base64").toString()).toBe("command output");
    expect(start).toHaveBeenCalledOnce();
    const unavailable = new CompanionCommandOutput(root);
    try {
      expect(await unavailable.handlers().system_command_sandbox_capture!(params)).toMatchObject({ ok: false, errorCode: "system_sandbox_workspace_unavailable" });
    } finally { unavailable.close(); }
  } finally { companion.close(); }
});

import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { captureExecFilesystemSnapshot } from "../../../plugins/exec/source/filesystem-observer.js";
import { retainedOutputFailure } from "../../../plugins/exec/source/retained-output-failure.js";
import { finalizeExecResult } from "../../../plugins/exec/source/result-presentation.js";
import type {
  ExecProcessSnapshot,
  ExecStreamSnapshot,
  PendingExecExecution,
} from "../../../plugins/exec/source/types.js";
import {
  createExecOutputFixture,
  disposeExecOutputFixtures,
  readSingleOutputOwner,
} from "./support/exec-output-fixture.js";

afterEach(disposeExecOutputFixtures);

function emptyTerminalStream(): ExecStreamSnapshot {
  return {
    text: "",
    sawOutput: false,
    metadata: {
      truncated: false,
      originalChars: 0,
      returnedChars: 0,
      omittedChars: 0,
    },
  };
}

async function createTerminalEvidenceFixture() {
  const fixture = await createExecOutputFixture();
  const root = fixture.config.paths.agentWorkDir;
  const execution: PendingExecExecution = {
    commandPreview: "terminal evidence fixture",
    cwd: { absolutePath: root, logicalPath: "." },
    filesystemStateBefore: await captureExecFilesystemSnapshot(root, "."),
    hardTimeoutMs: 5000,
    idleTimeoutMs: 5000,
  };
  const snapshot: ExecProcessSnapshot = {
    processId: "terminal-evidence-process",
    status: "settled",
    exitCode: 1,
    terminationReason: "completed",
    elapsedMs: 1,
    stdout: emptyTerminalStream(),
    stderr: emptyTerminalStream(),
  };
  return { root, execution, snapshot };
}

test("a nonzero exit preserves files and streams and lists the observed effects only in the change receipt", async () => {
  const fixture = await createExecOutputFixture();
  const request = fixture.createRequest();
  const params = {
    cwd: ".",
    command: `node -e "require('node:fs').writeFileSync('changed.txt','saved'); process.stdout.write('retained stdout\\n'); process.stderr.write('retained stderr\\n'); process.exitCode=1"`,
  };
  const result = await request.handlers.exec(params, request.admittedContext("exec", params));

  expect(result).toMatchObject({
    ok: false,
    exitCode: 1,
    errorCode: "non_zero_exit",
    stdout: "retained stdout\n",
    stderr: "retained stderr\n",
    data: { controlRepair: "unavailable", filesystemObservation: { complete: true } },
  });
  expect(result.data).not.toHaveProperty("mutationEvidence");
  expect(result.contextTextFields).toBeUndefined();
  expect(result.actions).toContainEqual(expect.objectContaining({ target: "changed.txt" }));
  expect(result.content).toContain("Filesystem changes observed: 1 under CWD (.)");
  const effect = "- write_file: changed.txt (created)";
  expect(result.change?.content).toContain(effect);
  expect(result.content).not.toContain(effect);
  expect(result.error).not.toContain(effect);
  expect(result.error).toContain("The command exited with code 1.");
  expect(result.error).toContain("Filesystem changes observed: 1 under CWD (.)");
  expect(result.error).toContain("does not establish that earlier effects were undone");
  expect(result.content).not.toContain("retained stdout\n");
  await expect(readFile(join(fixture.config.paths.agentWorkDir, "changed.txt"), "utf8"))
    .resolves.toBe("saved");

  const { directory } = await readSingleOutputOwner(fixture.context.stateDir);
  const streams = await Promise.all((await readdir(directory))
    .filter((name) => name.endsWith(".bytes"))
    .map((name) => readFile(join(directory, name), "utf8")));
  expect(streams).toHaveLength(2);
  expect(streams).toEqual(expect.arrayContaining(["retained stdout\n", "retained stderr\n"]));
});

test("exec_wait reports settled failure and effects without replaying the command or losing earlier output", async () => {
  const fixture = await createExecOutputFixture({ yieldAfterMs: 20 });
  const request = fixture.createRequest();
  const params = {
    cwd: ".",
    command: `node -e "require('node:fs').appendFileSync('executed-once.txt','x'); process.stdout.write('started\\n'); setTimeout(()=>{process.stderr.write('failed later\\n'); process.exitCode=1},300)"`,
  };
  let result = await request.handlers.exec(params, request.admittedContext("exec", params));
  expect(result.errorCode).toBe("exec_process_running");
  expect(result.data?.controlRepair).toBe("unavailable");
  expect(result.content).not.toContain("Filesystem changes observed:");
  const processId = String(result.data!.processId);
  const stdout = [result.stdout ?? ""];
  const stderr = [result.stderr ?? ""];
  const deadline = Date.now() + 5000;
  while (result.errorCode === "exec_process_running" && Date.now() < deadline) {
    const wait = { process_id: processId, cursor: Number(result.data!.nextCursor) };
    result = await request.handlers.exec_wait(wait, request.admittedContext("exec_wait", wait));
    stdout.push(result.stdout ?? "");
    stderr.push(result.stderr ?? "");
  }

  expect(result).toMatchObject({
    ok: false,
    exitCode: 1,
    errorCode: "non_zero_exit",
    data: { controlRepair: "unavailable", processId, processStatus: "completed" },
    change: { content: expect.stringContaining("executed-once.txt (created)") },
  });
  expect(result.content).toContain("Filesystem changes observed: 1 under CWD (.)");
  expect(result.error).toContain("Filesystem changes observed: 1 under CWD (.)");
  expect(stdout.join("")).toBe("started\n");
  expect(stderr.join("")).toBe("failed later\n");
  await expect(readFile(join(fixture.config.paths.agentWorkDir, "executed-once.txt"), "utf8"))
    .resolves.toBe("x");
}, 10_000);

test("an unavailable filesystem observation stays unknown instead of implying no changes", async () => {
  const { root, execution, snapshot } = await createTerminalEvidenceFixture();
  await writeFile(join(root, "unobserved.txt"), "saved");
  const result = await finalizeExecResult({
    snapshot,
    execution: { ...execution, filesystemStateBefore: null },
  });

  expect(result).toMatchObject({
    ok: false,
    exitCode: 1,
    errorCode: "non_zero_exit",
    actions: [],
    data: { controlRepair: "unavailable", filesystemObservation: { available: false } },
  });
  for (const text of [result.content, result.error]) {
    expect(text).toContain("Filesystem observation unavailable under CWD (.)");
    expect(text).toContain("changes are unknown");
    expect(text).not.toContain("No filesystem changes observed");
  }
  expect(result.data).not.toHaveProperty("mutationEvidence");
  await expect(readFile(join(root, "unobserved.txt"), "utf8")).resolves.toBe("saved");
});

test("an incomplete observation qualifies zero detected changes even when a new file exists", async () => {
  const { root, execution, snapshot } = await createTerminalEvidenceFixture();
  await writeFile(join(root, "new-outside-observed-set.txt"), "saved");
  const result = await finalizeExecResult({
    snapshot,
    execution: {
      ...execution,
      filesystemStateBefore: { ...execution.filesystemStateBefore!, complete: false },
    },
  });

  expect(result).toMatchObject({
    ok: false,
    exitCode: 1,
    errorCode: "non_zero_exit",
    actions: [],
    data: { controlRepair: "unavailable", filesystemObservation: { complete: false } },
  });
  for (const text of [result.content, result.error]) {
    expect(text).toContain("No filesystem changes observed under CWD (.)");
    expect(text).toContain("observation incomplete");
    expect(text).toContain("changes may be unobserved");
  }
  expect(result.data).not.toHaveProperty("mutationEvidence");
  await expect(readFile(join(root, "new-outside-observed-set.txt"), "utf8"))
    .resolves.toBe("saved");
});

test.each([
  ["hard_timeout", "exec_hard_timeout", 124],
  ["idle_timeout", "exec_idle_timeout", 124],
  ["aborted", "exec_aborted", 130],
] as const)("%s retains its failure classification alongside observed changes", async (terminationReason, errorCode, exitCode) => {
  const { root, execution, snapshot } = await createTerminalEvidenceFixture();
  await writeFile(join(root, "changed.txt"), "saved");
  const result = await finalizeExecResult({
    execution,
    snapshot: { ...snapshot, terminationReason, exitCode },
  });

  expect(result).toMatchObject({ ok: false, errorCode, exitCode, change: { content: expect.stringContaining("changed.txt (created)") } });
  expect(result.error).toContain("Filesystem changes observed: 1 under CWD (.)");
  expect(result.error).toContain("does not establish that earlier effects were undone");
});

test("successful mutation and requested cancellation retain their successful outcomes", async () => {
  const { root, execution, snapshot } = await createTerminalEvidenceFixture();
  await writeFile(join(root, "changed.txt"), "saved");
  const completed = await finalizeExecResult({
    execution,
    snapshot: { ...snapshot, exitCode: 0 },
  });
  const cancelled = await finalizeExecResult({
    execution,
    snapshot: { ...snapshot, exitCode: 130, terminationReason: "cancelled" },
    cancellationIsSuccess: true,
  });

  expect(completed).toMatchObject({ ok: true, exitCode: 0, data: { controlRepair: "unavailable" } });
  expect(completed.content).toContain("Exit code: 0");
  expect(cancelled).toMatchObject({ ok: true, exitCode: 130, data: { processStatus: "cancelled" } });
  for (const result of [completed, cancelled]) {
    expect(result.error).toBeUndefined();
    expect(result.errorCode).toBeUndefined();
    expect(result.content).toContain("Filesystem changes observed: 1 under CWD (.)");
  }
});

test("an empty successful process retains no_observable_result and its qualified observation", async () => {
  const { execution, snapshot } = await createTerminalEvidenceFixture();
  const result = await finalizeExecResult({ execution, snapshot: { ...snapshot, exitCode: 0 } });

  expect(result).toMatchObject({ ok: false, exitCode: 0, errorCode: "no_observable_result", actions: [] });
  expect(result.data?.controlRepair).toBe("unavailable");
  expect(result.content).not.toMatch(/^(Exit code|Process status):/m);
  expect(result.content).toContain("No filesystem changes observed under CWD (.)");
  expect(result.content).toContain("observation complete");
  expect(result.error).toContain("No filesystem changes observed under CWD (.)");
});

test("only a completed failure with a known exit and an unchanged observation permits control repair", async () => {
  const { execution, snapshot } = await createTerminalEvidenceFixture();
  const result = await finalizeExecResult({ execution, snapshot });
  expect(result.errorCode).toBe("non_zero_exit");
  expect(result.data).not.toHaveProperty("controlRepair");
  expect(retainedOutputFailure(snapshot).data?.controlRepair).toBe("unavailable");
  for (const overrides of [
    { exitCode: -1 }, { exitCode: undefined }, { exitCode: 124, terminationReason: "hard_timeout" },
    { exitCode: 130, terminationReason: "cancelled" },
  ] as const) {
    const failure = await finalizeExecResult({ execution, snapshot: { ...snapshot, ...overrides } });
    expect(failure.data?.controlRepair).toBe("unavailable");
  }
});

test("sandbox failure needs an unchanged project receipt before reusing the command", async () => {
  const { execution, snapshot } = await createTerminalEvidenceFixture();
  const workspace = { includedFiles: 1, excludedInputs: 0, excludedOutputs: 0 };
  const finish = (overrides: Partial<ExecProcessSnapshot>) => finalizeExecResult({
    execution: { ...execution, sandboxed: true }, snapshot: { ...snapshot, workspace, ...overrides },
  });
  expect((await finish({})).data).not.toHaveProperty("controlRepair");
  for (const overrides of [
    { workspace: undefined }, { workspace: { ...workspace, temporary: true } },
    { workspace: { ...workspace, directoriesChanged: true } }, { workspace: { ...workspace, excludedOutputs: 1 } },
    { workspace: { ...workspace, fileReceiptId: "saved" } }, { appliedFiles: 1 },
    { workspace: { ...workspace, remainingChanges: { patchOnly: 1, other: 0 } } },
    { changeSetId: "pending" }, { sandboxWritebackWithheld: true }, { exitCode: 0 },
  ] as const) {
    expect((await finish(overrides)).data?.controlRepair).toBe("unavailable");
  }
});

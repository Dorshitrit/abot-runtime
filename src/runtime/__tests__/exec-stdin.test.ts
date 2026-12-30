import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as shell from "../../../plugins/exec/source/shell-process.js";
import { createExecHandlers } from "../../../plugins/exec/source/handlers.js";
import { EXEC_STDIN_MAX_CHARS } from "../../../plugins/exec/source/settings.js";
import { createExecAdapter } from "../../../plugins/exec/source/validation.js";
import type { PluginCommandSandbox } from "../../plugin-sdk/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ToolApprovalController } from "../ports.js";
import { createExecOutputFixture, disposeExecOutputFixtures } from "./support/exec-output-fixture.js";
import { createExecApprovalFixture } from "./support/exec-sensitive-approval-fixture.js";
import { EXEC_APPROVAL_FINAL } from "./support/exec-sensitive-approval-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  await disposeExecOutputFixtures();
  resetDebugLoggerConfig();
});

const policies = ["execution-agent-v1", "supervisor-worker-v1"] as const;
const command = process.platform === "win32"
  ? "[IO.File]::AppendAllText((Join-Path $PWD 'news.txt'),[Console]::In.ReadToEnd(),[Text.UTF8Encoding]::new($false))"
  : "cat >> news.txt";
const literal = "  שלום 🌐\r\n'\" $HOME $(touch unexpected) \\n\nEOF\n  ";

test.each(policies)("%s approves each input separately and appends only its literal bytes", async policy => {
  const fixture = await createExecApprovalFixture();
  const directory = fixture.config.paths.agentWorkDir;
  const file = join(directory, "news.txt");
  await writeFile(file, "original\n");
  const inputs = [literal, " \t\r\n"];
  const requestToolApproval = vi.fn<ToolApprovalController["requestToolApproval"]>()
    .mockResolvedValueOnce({approved: true}).mockResolvedValueOnce({approved: true});
  const run = fixture.start({
    policy, mode: "ask", approval: {requestToolApproval},
    commands: inputs.map(stdin => ({command, stdin})),
  });
  await expect(run.pending).resolves.toMatchObject({output: EXEC_APPROVAL_FINAL});
  expect(fixture.execute).toHaveBeenCalledTimes(2);
  expect(requestToolApproval).toHaveBeenCalledTimes(2);
  for (const [index, [request]] of requestToolApproval.mock.calls.entries()) {
    const params = {command, cwd: ".", stdin: inputs[index]};
    expect(request.call).toEqual({tool: "exec", params});
    expect(request.meta).toMatchObject(params);
    expect(fixture.execute.mock.calls[index]![0]).toEqual(params);
  }
  expect(await readFile(file, "utf8")).toBe("original\n" + inputs.join(""));
  await expect(access(join(directory, "unexpected"))).rejects.toMatchObject({code: "ENOENT"});
}, 30_000);

test.each(policies)("%s omits null input without making it required", async policy => {
  const fixture = await createExecApprovalFixture();
  const run = fixture.start({policy, mode: "full_plus", commands: [{command: "echo ok", stdin: null}]});
  await expect(run.pending).resolves.toMatchObject({output: EXEC_APPROVAL_FINAL});
  expect(fixture.execute).toHaveBeenCalledOnce();
  expect(fixture.execute.mock.calls[0]![0]).toEqual({command: "echo ok", cwd: "."});
}, 15_000);

test("a host pipe failure cannot turn into successful execution", async () => {
  const {context, settings} = await createExecOutputFixture();
  const {exec} = createExecHandlers(context, settings);
  const spawn = shell.spawnExecShell;
  const fault = vi.spyOn(shell, "spawnExecShell").mockImplementationOnce((...args) => {
    const child = spawn(...args);
    child.stdin!.destroy(Object.assign(new Error("write failed"), {code: "EIO"}));
    return child;
  });
  try {
    const result = await exec({command: "echo ok", stdin: "test"});
    expect(result).toMatchObject({ok: false, errorCode: "exec_stdin_failed"});
  } finally { fault.mockRestore(); }
});

async function isolated() {
  const {context, settings} = await createExecOutputFixture();
  const start = vi.fn<PluginCommandSandbox["start"]>().mockImplementation(async () => ({
    stdout: Readable.from([Buffer.from("ok\n")]), stderr: Readable.from([]), cancel() {},
    completion: Promise.resolve({exitCode: 0}),
  }));
  const handlers = createExecHandlers({...context, commandSandbox: {start}}, settings);
  return {start, exec: handlers.exec};
}

test("isolated Exec forwards empty and literal input once, excluding it from the result", async () => {
  const {exec, start} = await isolated();
  for (const stdin of [undefined, null, "", literal + "\0", "界".repeat(EXEC_STDIN_MAX_CHARS)]) {
    const result = await exec({command: "cat > /dev/null && echo ok", stdin});
    expect(result.errorCode).toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
    const [request] = start.mock.calls[0]!;
    expect(request.command).toBe("cat > /dev/null && echo ok");
    if (stdin == null) expect(request).not.toHaveProperty("stdin");
    else expect(request.stdin).toBe(stdin);
    if (stdin) expect(JSON.stringify(result)).not.toContain(JSON.stringify(stdin));
    start.mockClear();
  }
});

test("invalid input fails validation and cannot start a command", async () => {
  const {exec, start} = await isolated();
  const adapter = createExecAdapter(true);
  for (const stdin of [false, 1, {}, ["text"], "\ud800", "x".repeat(EXEC_STDIN_MAX_CHARS + 1)]) {
    const params = {command: "cat", stdin};
    expect(adapter.validateCall!({tool: "exec", params})).toMatchObject({error: expect.stringContaining("stdin")});
    expect(await exec(params)).toMatchObject({errorCode: "exec_stdin_invalid"});
  }
  expect(start).not.toHaveBeenCalled();
});

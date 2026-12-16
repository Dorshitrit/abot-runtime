import { execFile, spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import type { PluginCommandSandbox, SandboxCommandProcess } from "../../plugin-contract/command-sandbox.js";
import { runCodeModeScript, type CodeModeScriptRequest } from "../capabilities/code-mode/guest.js";
import { codeModeGuestProgram } from "../capabilities/code-mode/guest-program.js";
import { WORKER_CAPABILITY_COUNT_MAX } from "../orchestration/worker-capabilities/contracts.js";

const python = process.platform === "win32" ? "python" : "python3";
const hasPython = spawnSync(python, ["-I", "-S", "-B", "-c", "import sys; assert sys.version_info >= (3, 9)"]).status === 0;
const runPython = promisify(execFile);
const operations = ["list_records", "find_record"];

function completed(output: string, stderr = "", exitCode = 0): SandboxCommandProcess {
  return {
    stdout: Readable.from([Buffer.from(output)]), stderr: Readable.from([Buffer.from(stderr)]),
    completion: Promise.resolve({exitCode}), cancel: vi.fn(),
  };
}

// Run only the known guest interpreter with fixture JSON. Never execute a
// command supplied by the test caller or assume a managed VM is installed.
function pythonSandbox(): PluginCommandSandbox {
  return {start: vi.fn(async (request, paths) => {
    expect(paths).toBeUndefined();
    expect(request.cwd).toBe(".");
    const prefix = "/usr/bin/python3 -I -S -B -c '" + codeModeGuestProgram.replaceAll("'", "'\\''") + "' ";
    expect(request.command.startsWith(prefix)).toBe(true);
    const encoded = request.command.slice(prefix.length);
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/u);
    const {stdout, stderr} = await runPython(python, ["-I", "-S", "-B", "-c", codeModeGuestProgram, encoded]);
    return completed(stdout, stderr);
  })};
}

function run(script: string, sandbox: PluginCommandSandbox, invoke: CodeModeScriptRequest["invoke"], signal = new AbortController().signal) {
  return runCodeModeScript({script, operations, sandbox, invoke, signal});
}

test.skipIf(!hasPython)("executes one dependent call at a time and returns only projected plugin values", async () => {
  const sandbox = pythonSandbox();
  const query = "קומיקס 'quoted' $ and newlines\nkept as data";
  const invoke = vi.fn<CodeModeScriptRequest["invoke"]>()
    .mockResolvedValueOnce({data: {items: [{title: query}], extra: "intermediate only"}})
    .mockResolvedValueOnce({data: {items: [{title: "next"}]}});
  const result = await run([
    "a = list_records(maxItems=2)",
    'b = find_record(query=a["data"]["items"][0]["title"])',
    'return {"first": a["data"]["items"][0]["title"], "more": [b["data"]["items"][0]["title"]]}',
  ].join("\n"), sandbox, invoke);
  expect(invoke.mock.calls.map(([operation, controls]) => [operation, controls])).toEqual([
    ["list_records", {maxItems: 2}], ["find_record", {query}],
  ]);
  expect(sandbox.start).toHaveBeenCalledTimes(3);
  expect(result).toEqual({first: query, more: ["next"]});
});

test.skipIf(!hasPython)("uses the read's content in the next call and returns only the selected field", async () => {
  const invoke = vi.fn<CodeModeScriptRequest["invoke"]>()
    .mockResolvedValueOnce({ content: "Record 27", data: null })
    .mockResolvedValueOnce({ content: "Selected details", data: null });
  const result = await run([
    'record = call("list_records", {})',
    'details = call("find_record", {"query": record["content"]})',
    'return details["content"]',
  ].join("\n"), pythonSandbox(), invoke);
  expect(invoke.mock.calls[1]![1]).toEqual({ query: "Record 27" });
  expect(result).toBe("Selected details");
});

test.skipIf(!hasPython)("dispatches exact operation and control identifiers throughout a full worker catalog", async () => {
  const exactIds = ["read-record.1", "דוגמה:2", "class", "call", "3d"];
  const available = [...exactIds, ...Array.from({length: WORKER_CAPABILITY_COUNT_MAX - exactIds.length}, (_, n) => "op" + n)];
  const invoke = vi.fn<CodeModeScriptRequest["invoke"]>(async operation => ({value: operation}));
  const script = [
    'a = call("read-record.1", {})',
    'b = call("דוגמה:2", {"control-key": a["value"]})',
    'c = call("class", {"מפתח:1": b["value"]})',
    'd = call("call", {"from": c["value"]})',
    'e = call("3d", {"2d": d["value"]})',
    'return [e["value"], d["value"]]',
  ].join("\n");
  const result = await runCodeModeScript({script, operations: available, sandbox: pythonSandbox(), invoke, signal: new AbortController().signal});
  expect(result).toEqual(["3d", "call"]);
  expect(invoke.mock.calls.map(([operation, controls]) => [operation, controls])).toEqual([
    ["read-record.1", {}], ["דוגמה:2", {"control-key": "read-record.1"}], ["class", {"מפתח:1": "דוגמה:2"}],
    ["call", {from: "class"}], ["3d", {"2d": "call"}],
  ]);
});

test.skipIf(!hasPython).each([
  ['other = private_operation()', "unknown_operation"],
  ['import math', "expected_assignment"],
  ['a = list_records()', "invalid_variable"],
  ['b = find_record(query=missing)', "unknown_variable"],
  ['b = find_record(query=a.items())', "unsupported_expression"],
  ['b = find_record(a)', "expected_keyword_controls"],
  ['b = find_record(query=a[-1])', "invalid_index"],
  ['b = find_record(ｑuery=a)', "invalid_control"],
  ['b = call(a, {})', "expected_operation_literal"],
  ['b = call("outside_catalog", {})', "unknown_operation"],
  ['b = call("find_record", a)', "expected_control_object"],
  ['b = call("find_record", {a: "value"})', "invalid_object_key"],
  ['b = call("find_record", {"key": a, "key": a})', "invalid_object_key"],
  ['b = call("find_record", {"": a})', "invalid_control"],
  ['call = list_records()', "invalid_variable"],
  ['b = call(query=a)', "expected_exact_call"],
])("rejects an invalid future step before dispatching any call", async (invalid, reason) => {
  const invoke = vi.fn();
  await expect(run("a = list_records()\n" + invalid + "\nreturn a", pythonSandbox(), invoke))
    .rejects.toThrow("code_mode_" + reason);
  expect(invoke).not.toHaveBeenCalled();
});

test.skipIf(!hasPython).each(['"invented"', '{"title": a["title"], "rating": 5}', '[]', '{}'])(
  "requires every returned value to come from a plugin result", async expression => {
    const invoke = vi.fn();
    await expect(run("a = list_records()\nreturn " + expression, pythonSandbox(), invoke))
      .rejects.toThrow("code_mode_expected_result_reference");
    expect(invoke).not.toHaveBeenCalled();
  },
);

test.skipIf(!hasPython)("a missing result path stops before its dependent call", async () => {
  const invoke = vi.fn().mockResolvedValue({data: []});
  await expect(run('a = list_records()\nb = find_record(query=a["data"][0])\nreturn b', pythonSandbox(), invoke))
    .rejects.toThrow("code_mode_result_path_unavailable");
  expect(invoke).toHaveBeenCalledTimes(1);
});

test.skipIf(!hasPython)("checks the whole call budget before invoking any child", async () => {
  const script = [...Array.from({length: 9}, (_, n) => "a" + n + " = list_records()"), "return a0"].join("\n");
  const invoke = vi.fn();
  await expect(run(script, pythonSandbox(), invoke)).rejects.toThrow("code_mode_expected_calls_and_return");
  expect(invoke).not.toHaveBeenCalled();
});

test.skipIf(!hasPython)("bounds intermediate results as well as repeated projections of one result", async () => {
  const script = 'a = list_records()\nreturn [a["text"], a["text"]]';
  const invoke = vi.fn().mockResolvedValueOnce({text: "z".repeat(100_000)}).mockResolvedValueOnce({text: "z".repeat(18_000)});
  await expect(run(script, pythonSandbox(), invoke)).rejects.toThrow("code_mode_input_too_large");
  await expect(run(script, pythonSandbox(), invoke)).rejects.toThrow("code_mode_reply_too_large");
  expect(invoke).toHaveBeenCalledTimes(2);
});

test.skipIf(!hasPython)("a near-limit transcript fits the command sandbox bridge header", async () => {
  const sandbox = pythonSandbox();
  const invoke = vi.fn().mockResolvedValue({unused: "q".repeat(79 * 1024), title: "small projection"});
  expect(await run('a = list_records()\nreturn a["title"]', sandbox, invoke)).toBe("small projection");
  const replay = vi.mocked(sandbox.start).mock.calls[1][0].command;
  expect(Buffer.byteLength(replay)).toBeLessThan(128 * 1024);
});

test.skipIf(!hasPython)("keeps records with an omitted optional field", async () => {
  const invoke = vi.fn().mockResolvedValue({data: {items: [{title: "record", description: undefined}]}});
  const result = await run('a = list_records()\nreturn a["data"]["items"][0]', pythonSandbox(), invoke);
  expect(result).toEqual({title: "record"});
});

test.each([
  [JSON.stringify({kind: "call", index: 0, operation: "other", controls: {}}), "guest_invalid_call"],
  [JSON.stringify({kind: "call", index: 1, operation: operations[0], controls: {}}), "guest_invalid_frame"],
  ["{invalid frame including private data", "guest_execution_failed"],
  ["x".repeat(32 * 1024 + 1), "guest_output_limit"],
])("validates each sandbox reply before invoking a plugin", async (frame, reason) => {
  const invoke = vi.fn();
  const child = completed(frame);
  await expect(run("a = list_records()\nreturn a", {start: async () => child}, invoke))
    .rejects.toThrow("code_mode_" + reason);
  expect(invoke).not.toHaveBeenCalled();
});

test("fails closed when guest setup or execution fails and suppresses raw diagnostics", async () => {
  const invoke = vi.fn();
  await expect(run("a = list_records()\nreturn a", {start: async () => {throw new Error("private host path");}}, invoke))
    .rejects.toThrow("code_mode_sandbox_unavailable");
  await expect(run("a = list_records()\nreturn a", {start: async () => completed("{}", "private diagnostic", 1)}, invoke))
    .rejects.toThrow("code_mode_guest_execution_failed");
  await expect(run("a = list_records()\nreturn a", {start: async () => completed("", "unavailable", 127)}, invoke))
    .rejects.toThrow("code_mode_guest_python_unavailable");
  expect(invoke).not.toHaveBeenCalled();
});

test("request cancellation also reaches an in-flight child operation", async () => {
  const cancelled = new AbortController();
  const sandbox = {start: vi.fn(async () => completed(JSON.stringify({
    kind: "call", index: 0, operation: operations[0], controls: {},
  })))};
  const invoke = vi.fn<CodeModeScriptRequest["invoke"]>(async (_op, _controls, signal) => {
    cancelled.abort(new Error("request cancelled"));
    expect(signal.aborted).toBe(true);
    return new Promise(() => {});
  });
  await expect(run("a = list_records()\nreturn a", sandbox, invoke, cancelled.signal)).rejects.toThrow("request cancelled");
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(sandbox.start).toHaveBeenCalledTimes(1);
});

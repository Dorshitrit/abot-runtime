import { once } from "node:events";
import { text } from "node:stream/consumers";
import { expect, test } from "vitest";
import { killExecProcessTree, spawnExecShell } from "../../../plugins/exec/source/shell-process.js";
import { WINDOWS_EXEC_BOOTSTRAP, windowsExecLaunch } from "../../../plugins/exec/source/windows-shell-bootstrap.js";
import { WINDOWS_EXEC_JOB_SOURCE } from "../../../plugins/exec/source/windows-job-source.js";

const literal = " \tשלום 🌍\r\n$HOME $(echo substituted) \\n ' \" \\ `whoami`\nEOF\n  ";
const windows = process.platform === "win32";
const echoInput = windows
  ? "[Console]::OpenStandardInput().CopyTo([Console]::OpenStandardOutput())"
  : "cat";

async function run(command: string, stdin?: string) {
  const child = spawnExecShell(command, process.cwd(), stdin);
  const deadline = setTimeout(() => killExecProcessTree(child), 20_000);
  try {
    const [[exit], stdout, stderr] = await Promise.all([
      once(child, "close"),
      text(child.stdout),
      text(child.stderr),
    ]);
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(deadline);
  }
}

test("host Exec passes literal UTF-8 and EOF without an extra newline", async () => {
  expect(await run(echoInput, literal)).toEqual({ exit: 0, stdout: literal, stderr: "" });
}, 30_000);

test.each([undefined, ""])("host Exec closes stdin for %j", async stdin => {
  expect(await run(echoInput, stdin)).toEqual({ exit: 0, stdout: "", stderr: "" });
}, 30_000);

test("a host command can exit without reading its entire pipe", async () => {
  expect(await run("exit 17", "界".repeat(24_576))).toEqual({ exit: 17, stdout: "", stderr: "" });
}, 30_000);

test("Windows frames the bootstrap by UTF-8 byte length and keeps both data fields off argv", () => {
  const command = "Write-Output 'שלום 🌍'";
  const envelope = Buffer.from(JSON.stringify({ source: WINDOWS_EXEC_JOB_SOURCE, command }));
  const { bootstrap, input } = windowsExecLaunch(command, literal);
  expect(input.subarray(0, envelope.length)).toEqual(envelope);
  expect(input.subarray(envelope.length)).toEqual(Buffer.from(literal));
  expect(bootstrap).toContain(`ReadBytes(${envelope.length})`);
  expect(bootstrap).not.toContain("ReadToEnd");
  expect(bootstrap).not.toContain(command);
  expect(bootstrap).not.toContain(literal);
  expect(windowsExecLaunch(command)).toEqual({ bootstrap: WINDOWS_EXEC_BOOTSTRAP, input: envelope });
});

test.skipIf(!windows)("PowerShell passes the remainder of the pipe to a native child", async () => {
  const node = process.execPath.replaceAll("'", "''");
  const result = await run(`& '${node}' -e 'process.stdin.pipe(process.stdout)'`, literal);
  expect(result).toEqual({ exit: 0, stdout: literal, stderr: "" });
}, 30_000);

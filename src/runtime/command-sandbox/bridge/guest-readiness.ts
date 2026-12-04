import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxCommandResult } from "../../../plugin-contract/command-sandbox.js";
import { disposeLinuxPrivateTree, startLinuxSandbox, verifyLinuxSandboxReadiness } from "../linux/index.js";
import { linuxScratch } from "./linux-command.js";

export const guestReadinessFailureCode = "ABOT_SANDBOX_READINESS_CHECK_FAILED";
// The child responds only after EOF and an exact input match. This exercises
// libuv's default child stdio in both directions inside the enforcing guest.
const childInputScript = [
  'let input = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", chunk => { input += chunk; });',
  'process.stdin.on("end", () => {',
  '  if (input === "pipe-input") process.stdout.write("child-ready");',
  '  else process.exitCode = 1;',
  '});',
].join("\n");

export const nodeChildReadinessCode = [
  'const {spawn} = require("node:child_process");',
  `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childInputScript)}]);`,
  'let output = "";',
  'child.stdout.setEncoding("utf8");',
  'child.stdout.on("data", chunk => { output += chunk; });',
  'child.stderr.resume();',
  'child.on("error", () => { process.exitCode = 1; });',
  'child.stdin.on("error", () => { process.exitCode = 1; });',
  'child.on("close", code => {',
  '  if (code !== 0 || output !== "child-ready") process.exitCode = 1;',
  '  else process.stdout.write("child-ready\\n");',
  '});',
  'child.stdin.end("pipe-input");',
].join("\n");

export const nodeChildReadinessCommand = `/usr/bin/node -e '${nodeChildReadinessCode}'`;
const readinessCommand = [
  "/usr/bin/env /usr/bin/node --version",
  "/usr/bin/npm --version",
  nodeChildReadinessCommand,
  "if [ -e /usr/bin/python3 ]; then /usr/bin/python3 -I -c 'import encodings, os; assert b\"ready\".decode() == \"ready\"'; fi",
].join(" && ");
const readinessTimeoutMs = 5_000;

function hasSuccessfulReadinessExit(result: SandboxCommandResult): boolean {
  if (result.timedOut) return false;
  return result.exitCode === 0;
}

export function isGuestReadinessFailure(error: unknown): boolean {
  return error instanceof Error && error.message === guestReadinessFailureCode;
}

async function runGuestReadinessCommand(parent: string): Promise<void> {
  const directory = await mkdtemp(join(parent, "readiness-"));
  try {
    const child = await startLinuxSandbox({ directory, relativeCwd: ".", command: readinessCommand, timeoutMs: readinessTimeoutMs });
    child.stdout.resume();
    child.stderr.resume();
    // The supervisor settles only after authenticating the sandbox exit and
    // confirming namespace quiescence; a launcher exit alone is insufficient.
    const result = await child.completion;
    if (!hasSuccessfulReadinessExit(result)) throw new Error(guestReadinessFailureCode);
  } finally {
    await disposeLinuxPrivateTree(directory);
  }
}

/** No project inputs, dependencies or network are used by this fixed check. */
export async function verifyGuestSandboxReadiness(): Promise<void> {
  // Complete all trust, resource and bubblewrap-feature checks before creating
  // scratch. startLinuxSandbox repeats the directory-specific preflight.
  await verifyLinuxSandboxReadiness();
  const parent = await linuxScratch();
  try { await runGuestReadinessCommand(parent); }
  catch { throw new Error(guestReadinessFailureCode); }
}

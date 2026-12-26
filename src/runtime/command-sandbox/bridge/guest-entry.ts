import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { readFrames, writeFrame } from "./frames.js";
import { parseStart, receiveGuestInputs } from "./guest-input.js";
import { disposeLinuxPrivateTree } from "../linux/index.js";
import { guestReadinessFailureCode, isGuestReadinessFailure, verifyGuestSandboxReadiness } from "./guest-readiness.js";
import { linuxScratch, runLinuxCopy } from "./linux-command.js";

async function serveGuest(): Promise<void> {
  const frames = readFrames(process.stdin, 560 * 1024 * 1024);
  const header = await frames.next();
  const request = parseStart(header.value);
  const lost = new AbortController();
  const timeout = setTimeout(() => { lost.abort(); process.stdin.destroy(); }, request.timeoutMs);
  const disconnect = () => lost.abort();
  process.stdin.on("end", disconnect);
  process.stdout.on("error", disconnect);
  process.once("SIGTERM", disconnect);
  process.once("SIGHUP", disconnect);
  const parent = await linuxScratch();
  const scratch = await mkdtemp(join(parent, "guest-"));
  try {
    const directory = join(scratch, "project");
    await mkdir(directory, {mode: 0o700});
    const input = await receiveGuestInputs(frames, directory, join(scratch, "npm"), lost.signal);
    // The host owns the input lease. Any further frame or EOF cancels the active command.
    void frames.next().then(disconnect, disconnect);
    const child = await runLinuxCopy(directory, input.files, input.npmDirectory, {...request, signal: lost.signal}, input.directories);
    async function output(stream: Readable, type: string) {
      for await (const chunk of stream) {
        const data = Buffer.from(chunk);
        for (let offset = 0; offset < data.length; offset += 32 * 1024)
          await writeFrame(process.stdout, {type, data: data.subarray(offset, offset + 32 * 1024).toString("base64")});
      }
    }
    const drain = Promise.all([output(child.stdout, "stdout"), output(child.stderr, "stderr")]);
    void drain.catch(() => {child.cancel(); lost.abort();});
    const [run, io] = await Promise.allSettled([child.completion, drain]);
    if (run.status === "rejected") throw run.reason;
    if (io.status === "rejected") throw io.reason;
    const result = run.value;
    for (const change of result.changes) {
      lost.signal.throwIfAborted();
      await writeFrame(process.stdout, {type: "change", path: change.path, executable: change.executable,
        ...(change.removed ? {removed: true} : {}), ...(change.renamedFrom ? {renamedFrom: change.renamedFrom} : {}),
        data: change.after === null ? null : Buffer.from(change.after).toString("base64")});
    }
    await writeFrame(process.stdout, {type: "done", exitCode: result.exitCode, timedOut: Boolean(result.timedOut),
      omitted: result.omitted, exclusions: result.exclusions, directories: result.directories});
  } finally {
    clearTimeout(timeout);
    process.removeListener("SIGTERM", disconnect);
    process.removeListener("SIGHUP", disconnect);
    await disposeLinuxPrivateTree(scratch);
  }
}

// One protocol session per invocation. Closing stdio releases the host lease.
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--ready") {
    await verifyGuestSandboxReadiness();
    await new Promise<void>((resolve, reject) => process.stdout.write("ready\n", error => error ? reject(error) : resolve()));
    return;
  }
  if (args.length) throw new Error("sandbox_bridge_arguments");
  await serveGuest();
}
void main().then(() => process.exit(0), (error: unknown) => {
  if (!isGuestReadinessFailure(error)) process.exit(1);
  process.stderr.write(guestReadinessFailureCode + "\n", () => process.exit(1));
});

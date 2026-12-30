import type { ChildProcess } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { pinNamespace, waitForNamespaceExit } from "./namespace.js";
import { Readable, Transform, type Duplex } from "node:stream";
import type { SandboxCommandProcess, SandboxCommandResult } from "../../../plugin-contract/command-sandbox.js";
import { linuxSandboxError } from "./plan.js";

const outputBytes = 16 * 1024 * 1024;

export function confirmedExit(status: string, code: number | null): boolean {
  if (code === null || !Number.isInteger(code) || code < 0 || code > 255) return false;
  let child = false, exited = false;
  try {
    for (const line of status.trim().split("\n")) {
      const record: unknown = JSON.parse(line);
      if (!record || typeof record !== "object") return false;
      if ("child-pid" in record) {
        if (child || exited || typeof record["child-pid"] !== "number" ||
            !Number.isSafeInteger(record["child-pid"]) || record["child-pid"] < 1) return false;
        child = true;
      }
      if ("exit-code" in record) {
        if (!child || exited || record["exit-code"] !== code) return false;
        exited = true;
      }
    }
    return child && exited;
  } catch { return false; }
}

export function superviseLinuxChild(child: ChildProcess, deadline: number, signal: AbortSignal | undefined,
  cgroup: string, clean: () => Promise<void>, stdin?: string): Promise<SandboxCommandProcess> {
  let reason: Error | undefined, receipt = "", ready = false, closed = false, bytes = 0;
  let started!: (process: SandboxCommandProcess) => void, failed!: (error: Error) => void;
  let settle!: (result: SandboxCommandResult) => void, reject!: (error: Error) => void;
  const startup = new Promise<SandboxCommandProcess>((resolve, reject) => { started = resolve; failed = reject; });
  const completion = new Promise<SandboxCommandResult>((resolve, fail) => { settle = resolve; reject = fail; });
  // A fast failure may precede the caller receiving the process handle.
  void completion.catch(() => {});
  const drainOutputs: Array<() => void> = [];
  function stop(why: string) {
    if (closed || reason) return;
    reason = linuxSandboxError(why);
    // Signal our own unreaped child only. Never signal a PID parsed from text.
    child.kill("SIGKILL");
    for (const drain of drainOutputs) queueMicrotask(drain);
  }
  function stream(source: Readable): Readable {
    const bounded = new Transform({ transform(data: Buffer, _, callback) {
      bytes += data.length;
      if (bytes > outputBytes) stop("output_limit");
      callback(null, bytes <= outputBytes ? data : undefined);
    } });
    source.on("error", () => { stop("output_failed"); bounded.end(); });
    drainOutputs.push(() => {
      source.unpipe(bounded);
      source.resume();
      bounded.end();
    });
    source.pipe(bounded);
    return bounded;
  }
  let pin: FileHandle | undefined, acquisition: Promise<void> | undefined;
  const onAbort = () => stop("cancelled");
  const timer = setTimeout(() => stop("timeout"), Math.max(1, deadline - Date.now()));
  const result = { stdout: stream(child.stdout!), stderr: stream(child.stderr!), completion, cancel: onAbort };
  // The caller is the exclusive producer of this fixed stdio map.
  const status = child.stdio[4] as Readable;
  const bootstrap = child.stdio.at(5) as Readable;
  const gate = child.stdio.at(6) as Duplex;
  gate.on("error", () => stop("namespace_unconfirmed"));
  child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    // Commands may exit without reading all input. Other pipe failures invalidate delivery.
    if (error.code !== "EPIPE" && error.code !== "ECONNRESET") stop("stdin_failed");
  });
  bootstrap.on("data", (data: Buffer) => {
    if (reason || !pin || ready || data.length !== 1 || data[0] !== 0x52) { stop("bootstrap_failed"); return; }
    // Only the trusted bootstrap owns the write side before the payload can start.
    // An inherited monitor copy can keep the descriptor open for the whole command.
    if (stdin !== undefined) {
      if (!child.stdin) return stop("stdin_unavailable");
      child.stdin.end(stdin, "utf8");
    }
    ready = true;
    started(result);
  });
  bootstrap.on("end", () => { if (!ready) stop("bootstrap_failed"); });
  status.on("data", (data: Buffer) => {
    if (data.length + receipt.length > 8192) stop("invalid_receipt");
    else {
      receipt += data.toString("latin1");
      if (!acquisition && !reason) {
        const records = receipt.split("\n").slice(0, -1);
        try {
          const pid = records.map(line => JSON.parse(line) as { "child-pid"?: number })
            .find(record => record["child-pid"] !== undefined)?.["child-pid"];
          if (pid !== undefined && child.pid) {
            acquisition = pinNamespace(pid, child.pid, cgroup).then(handle => {
              pin = handle;
              if (!reason && !closed) gate.end("run\n");
            }).catch(() => stop("namespace_unconfirmed"));
          }
        } catch { stop("invalid_receipt"); }
      }
    }
  });
  status.on("error", () => stop("invalid_receipt"));
  bootstrap.on("error", () => stop("bootstrap_failed"));
  child.once("error", () => { reason ??= linuxSandboxError("spawn_failed"); });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  child.once("close", async (code, termination) => {
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    // --as-pid-1 makes the reaped process the namespace init. The kernel
    // terminates its descendants before bubblewrap authenticates its exit.
    const complete = ready && !termination && confirmedExit(receipt, code);
    await acquisition;
    if (pin) {
      if (!complete) await waitForNamespaceExit(pin);
      await pin.close().catch(() => {});
    }
    try { await clean(); } catch { reason = linuxSandboxError("cleanup_failed"); }
    if (ready && pin && reason?.message === "sandbox_linux_timeout") {
      settle({ exitCode: 124, timedOut: true });
    } else if (reason || !complete) {
      const error = reason ?? linuxSandboxError("completion_unconfirmed");
      failed(error);
      reject(error);
    } else settle({ exitCode: code });
  });
  return startup;
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

type Verdict = { resolve(): void; reject(error: Error): void };

const transportError = () => new Error("windows_access_worker_failed");

/** One command owns one child. Each path gets a fresh verdict before the next is sent. */
export class WindowsAccessWorker {
  private child?: ChildProcessWithoutNullStreams;
  private closed = false;
  private queued: Promise<void> = Promise.resolve();
  private pending?: Verdict;
  private partial = "";
  private stderrBytes = 0;

  constructor(private readonly file: string, private readonly args: readonly string[]) {}

  verify(path: string, create: boolean): Promise<void> {
    if (this.closed || !path || path.length > 32_767 || path.includes("\0")) return Promise.reject(transportError());
    const check = this.queued.then(() => this.send(path, create));
    // A denied ACL is a verdict for this path. Later checks still go to the child.
    this.queued = check.catch(() => {});
    return check;
  }

  close(): void {
    this.stop(transportError());
  }

  private stop(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.reject(error);
    this.pending = undefined;
    const child = this.child;
    if (!child) return;
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }

  private send(path: string, create: boolean): Promise<void> {
    if (this.closed) return Promise.reject(transportError());
    this.stderrBytes = 0;
    const timer = setTimeout(() => {
      this.stop(new Error("windows_access_worker_failed", { cause: "windows_access_timeout" }));
    }, 10_000);
    return new Promise<void>((resolve, reject) => {
      this.pending = {resolve, reject};
      try {
        const child = this.child ?? this.start();
        const record = (create ? "C" : "V") + Buffer.from(path, "utf16le").toString("base64") + "\n";
        child.stdin.write(record, "ascii", error => { if (error) this.close(); });
      } catch {
        this.close();
      }
    }).finally(() => clearTimeout(timer));
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.file, this.args, {stdio: "pipe", windowsHide: true});
    this.child = child;
    const stop = () => this.close();
    child.once("error", stop);
    child.once("exit", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stdout.once("end", stop);
    child.stdout.on("data", (chunk: Buffer) => this.readVerdict(chunk));
    child.stderr.on("error", stop);
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBytes += chunk.length;
      if (this.stderrBytes > 16_384) this.close();
    });
    return child;
  }

  private readVerdict(chunk: Buffer): void {
    const pending = this.pending;
    // The longest reply is one ASCII digit followed by CRLF.
    if (!pending || this.partial.length + chunk.length > 3) return this.close();
    this.partial += chunk.toString("latin1");
    if (/^[0-5]\r?$/u.test(this.partial)) return;
    if (!/^[0-5]\r?\n$/u.test(this.partial)) return this.close();
    const code = Number(this.partial[0]);
    this.partial = "";
    this.pending = undefined;
    if (code === 0) pending.resolve();
    else pending.reject(Object.assign(new Error("windows_access_denied"), {code}));
  }
}

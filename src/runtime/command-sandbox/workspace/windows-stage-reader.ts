import { workspaceLimits, type DirectoryRequest } from "./contracts.js";
import type { Packet, ReadInput } from "./posix-directory.js";
import { spawnWindowsFileTask, windowsFilePacketLimit } from "./windows-directory.js";
import { windowsStagingSource } from "./windows-source.js";

const servePackets = [
  "$bootstrap=[Console]::In.ReadLine() | ConvertFrom-Json",
  "Add-Type -ReferencedAssemblies @('System.Web.Extensions') -TypeDefinition $bootstrap.source",
  "$sequence=0",
  "while ($null -ne ($line=[Console]::In.ReadLine())) {",
  "  $sequence++",
  "  $result=[AbotFilesystem]::Stage($line)",
  "  if ([Text.Encoding]::UTF8.GetByteCount($result) -gt " + windowsFilePacketLimit + ") { exit 1 }",
  "  [Console]::Write([string]$sequence + [char]9 + $result + [char]10)",
  "  [Console]::Out.Flush()",
  "  $line=$null",
  "  $result=$null",
  "}",
];

type PendingPacket = {
  prefix: string; chunks: Buffer[]; bytes: number;
  resolve: (packet: Packet) => void; reject: (error: Error) => void;
};

/** Each Stage call reopens and verifies the native handle chain. Only the compiled helper is reused. */
export function createWindowsStageReader(signal: AbortSignal) {
  const child = spawnWindowsFileTask(servePackets, signal);
  let pending: PendingPacket | undefined;
  let sequence = 0;
  let stopped = false;

  function stop(code = "sandbox_workspace_windows_unavailable") {
    if (stopped) return;
    stopped = true;
    pending?.reject(new Error(code));
    pending = undefined;
    child.kill();
  }

  child.stderr.resume();
  child.stdin.on("error", () => stop());
  child.stdout.on("error", () => stop());
  child.once("error", () => stop());
  const closed = new Promise<void>(resolve => child.once("close", () => { stop(); resolve(); }));
  child.stdout.on("data", (chunk: Buffer) => {
    const reply = pending;
    if (!reply) return stop("sandbox_workspace_windows_result");
    const newline = chunk.indexOf(10);
    if (newline !== -1 && newline !== chunk.length - 1) return stop("sandbox_workspace_windows_result");
    const data = newline < 0 ? chunk : chunk.subarray(0, newline);
    reply.bytes += data.length;
    if (reply.bytes > windowsFilePacketLimit + reply.prefix.length) return stop("sandbox_workspace_windows_result");
    reply.chunks.push(data);
    if (newline < 0) return;
    try {
      const frame = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(reply.chunks, reply.bytes));
      if (!frame.startsWith(reply.prefix)) return stop("sandbox_workspace_windows_result");
      const result = JSON.parse(frame.slice(reply.prefix.length)) as Packet;
      pending = undefined;
      reply.resolve(result);
    } catch { stop("sandbox_workspace_windows_result"); }
  });
  child.stdin.write(JSON.stringify({ source: windowsStagingSource }) + "\n");

  return {
    async packet(request: DirectoryRequest, reads?: ReadInput[]): Promise<Packet> {
      signal.throwIfAborted();
      if (pending || stopped) throw new Error("sandbox_workspace_windows_unavailable");
      const input = JSON.stringify({ rootPath: request.sourceRoot, rootIdentity: request.rootIdentity,
        relativePath: request.relative, identity: request.identity, reads, directoriesOnly: request.directoriesOnly,
        maxEntries: workspaceLimits.directoryEntries, maxFile: workspaceLimits.fileBytes });
      if (Buffer.byteLength(input) > windowsFilePacketLimit) throw new Error("sandbox_workspace_windows_result");
      return new Promise((resolve, reject) => {
        pending = { prefix: String(++sequence) + "\t", chunks: [], bytes: 0, resolve, reject };
        child.stdin.write(input + "\n");
      });
    },
    async close() {
      stop();
      await closed;
    },
  };
}

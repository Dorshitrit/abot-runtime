import { spawn } from "node:child_process";
import { join } from "node:path";
import { workspaceLimits, type DirectoryRequest } from "./contracts.js";
import type { Packet, ReadInput } from "./posix-directory.js";
import { windowsStagingSource } from "./windows-source.js";

const bootstrap = [
  "$ErrorActionPreference='Stop'",
  "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 2 }",
  "$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')",
  "[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)",
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
  "$p=[Console]::In.ReadToEnd() | ConvertFrom-Json",
  "Add-Type -ReferencedAssemblies @('System.Web.Extensions') -TypeDefinition $p.source",
  "[Console]::Write([AbotFilesystem]::Stage($p.input))",
].join(";");

export async function windowsDirectoryPacket(request: DirectoryRequest, reads?: ReadInput[]): Promise<Packet> {
  const input = JSON.stringify({ rootPath: request.sourceRoot, rootIdentity: request.rootIdentity,
    relativePath: request.relative, identity: request.identity, reads, directoriesOnly: request.directoriesOnly,
    maxEntries: workspaceLimits.directoryEntries, maxFile: workspaceLimits.fileBytes });
  return runWindowsFileTask<Packet>(windowsStagingSource, input, request.signal);
}

export async function runWindowsFileTask<T>(source: string, input: string, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const root = process.env.SystemRoot ?? "C:\\Windows";
  const executable = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", bootstrap], {
      cwd: join(root, "System32"), env: { SystemRoot: root, TEMP: process.env.TEMP, TMP: process.env.TMP },
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, signal,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = () => { child.kill(); reject(new Error("sandbox_workspace_windows_unavailable")); };
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) return stop();
      chunks.push(chunk);
    });
    child.stdin.on("error", stop);
    child.once("error", stop);
    child.once("close", code => {
      if (code !== 0 || size > 8 * 1024 * 1024) return stop();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("sandbox_workspace_windows_result")); }
    });
    child.stdin.end(JSON.stringify({ source, input }));
  });
}

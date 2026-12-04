import { saveConversationFiles } from "./review/conversation-files.js";
import { rm } from "node:fs/promises";
import type { SandboxCommandProcess, SandboxCommandRequest } from "../../plugin-contract/command-sandbox.js";
import { reserveCommandStaging } from "./staging-directory.js";
import { runManagedGuest } from "./bridge/client.js";
import { getManagedGuestInvocation } from "./host/readiness.js";
import { prepareSandboxNpmDependencies } from "./npm/prepare.js";
import { prepareCommandProject, type CommandProjectTarget } from "./project-command.js";
import { prepareSessionWorkspace } from "./workspace/session.js";
import type { WindowsWarmClient } from "./host/wsl-keep-warm.js";
import type { CommandSandboxDirectories } from "./service.js";

export async function startIsolatedCommand(
  request: SandboxCommandRequest, target: CommandProjectTarget | undefined, host: CommandSandboxDirectories,
  writeback?: "automatic" | "review", sessionId?: string, assertSessionLive?: () => Promise<void>, requestId?: string,
): Promise<SandboxCommandProcess> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const stopped = new AbortController();
  const sources = [timeout, stopped.signal];
  if (request.signal) sources.push(request.signal);
  const signal = AbortSignal.any(sources);
  signal.throwIfAborted();
  const invocation = await getManagedGuestInvocation(signal);
  let scratch: string | undefined;
  let warm: WindowsWarmClient | undefined;
  async function cleanup() {
    warm?.close();
    try { if (scratch) await rm(scratch, {force: true, recursive: true}); }
    finally { await invocation.release(); }
  }
  try {
    // An optional idle client must never prevent the command from running.
    try { warm = await invocation.openWarm?.(signal); } catch { /* WSL can release the guest normally. */ }
    signal.throwIfAborted();
    scratch = await reserveCommandStaging(host.stateDir, signal);
    const prepared = target
      ? await prepareCommandProject(target, host, scratch, writeback === "automatic", signal)
      : await prepareSessionWorkspace(host.stateDir, scratch, sessionId, request.cwd, assertSessionLive);
    const {workspace, relativeCwd, excludedInputs} = prepared;
    // Only the user's local project may authorize host-side package acquisition.
    const lock = target && workspace.baseline.files.get("package-lock.json");
    const npm = lock && workspace.baseline.files.has("package.json")
      ? await prepareSandboxNpmDependencies(Buffer.from(lock.text), {stagingParent: scratch, signal})
      : undefined;
    signal.throwIfAborted();
    const child = runManagedGuest(invocation, workspace, npm, {command: request.command, relativeCwd, timeoutMs: request.timeoutMs, signal});
    const completion = child.completion.then(async result => {
      const {exitCode} = result;
      if (result.timedOut || timeout.aborted) return {exitCode, timedOut: true as const};
      signal.throwIfAborted();
      const delivered = result.changes.length && exitCode !== null ? await prepared.save(result.changes, signal) : {};
      const {appliedPaths, fileVersions, ...receipt} = delivered as {appliedPaths?: Set<string>; fileVersions?: Map<string, string>; appliedFiles?: number; changeSetId?: string};
      // Failure to save presentation metadata cannot undo an already committed write.
      const fileReceiptId = sessionId && requestId && result.changes.length && exitCode !== null
        ? await saveConversationFiles(host.stateDir, sessionId, requestId, result.changes, workspace.baseline.files,
            !target, target?.projectIdentity, receipt.changeSetId, appliedPaths, fileVersions, assertSessionLive).catch(() => undefined)
        : undefined;
      if (exitCode === 0 && !signal.aborted) warm?.renew();
      return {exitCode, ...receipt, workspace: {includedFiles: workspace.baseline.files.size, ...(fileReceiptId ? {fileReceiptId} : {}),
        ...(target ? {} : {temporary: true as const}), excludedInputs, excludedOutputs: result.omitted}};
    }, (error: unknown) => {
      if (timeout.aborted) return {exitCode: null, timedOut: true as const};
      throw error;
    }).finally(cleanup);
    return {stdout: child.stdout, stderr: child.stderr, completion, cancel() {stopped.abort(); child.cancel();}};
  } catch (error) {
    await cleanup();
    throw error;
  }
}

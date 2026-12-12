import { saveConversationFiles } from "./review/conversation-files.js";
import { rm } from "node:fs/promises";
import type { SandboxCommandProcess, SandboxCommandRequest } from "../../plugin-contract/command-sandbox.js";
import { reserveCommandStaging } from "./staging-directory.js";
import { runManagedGuest } from "./bridge/client.js";
import { getManagedGuestInvocation } from "./host/readiness.js";
import { prepareSandboxNpmDependencies } from "./npm/prepare.js";
import { prepareCommandProject, type CommandProjectTarget, type SandboxChangeDelivery } from "./project-command.js";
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
    try {
      if (scratch) await rm(scratch, {force: true, recursive: true, maxRetries: process.platform === "win32" ? 3 : 0, retryDelay: 50});
    } catch (error) {
      // A staging cleanup failure is a host diagnostic. Keep the command's result or original error.
      const code = (error as NodeJS.ErrnoException).code ?? "unknown";
      process.emitWarning(`Could not remove command sandbox staging directory (${code}).`, {code: "ABOT_SANDBOX_CLEANUP_FAILED"});
    } finally { await invocation.release(); }
  }
  try {
    // An optional idle client must never prevent the command from running.
    try { warm = await invocation.openWarm?.(signal); } catch { /* WSL can release the guest normally. */ }
    signal.throwIfAborted();
    scratch = await reserveCommandStaging(host.stateDir, signal);
    const prepared = target
      ? await prepareCommandProject(target, host, scratch, writeback === "automatic", signal, {sessionId, requestId, assertSessionLive})
      : await prepareSessionWorkspace(host.stateDir, scratch, sessionId, request.cwd, assertSessionLive);
    const {workspace, relativeCwd, excludedInputs} = prepared;
    // Only the user's local project may authorize host-side package acquisition.
    const lock = target && workspace.baseline.files.get("package-lock.json");
    const npm = lock && workspace.baseline.files.has("package.json")
      ? await prepareSandboxNpmDependencies(Buffer.from(lock.text), {stagingParent: scratch, signal})
      : undefined;
    signal.throwIfAborted();
    const child = runManagedGuest(invocation, workspace, npm, {command: request.command, relativeCwd, timeoutMs: request.timeoutMs, signal,
      // Removals and renames reach every host folder a command may write back to, including agent work.
      ...(target?.projectIdentity ? {trackProjectMutations: true} : {})});
    const completion = child.completion.then(async result => {
      const {exitCode} = result;
      if (result.timedOut || timeout.aborted) return {exitCode, timedOut: true as const};
      signal.throwIfAborted();
      // A nonzero shell exit can still leave real changes, just as it would in a local folder.
      const deliverChanges = exitCode !== null && (result.changes.length > 0 || result.directories !== undefined);
      // A missing source can be a move to an excluded destination. Never turn that move into data loss.
      if (writeback === "automatic" && result.omitted && deliverChanges) {
        const moved = new Set(result.changes.map(change => change.renamedFrom));
        if (result.changes.some(change => change.after === null && !change.removed && !moved.has(change.path)))
          throw new Error("sandbox_sync_destination_omitted");
      }
      const delivered: SandboxChangeDelivery = deliverChanges ? await prepared.save(result.changes, signal, result.directories) : {};
      const {appliedPaths, fileVersions, remainingChanges, ...receipt} = delivered;
      // Failure to save presentation metadata cannot undo an already committed write.
      const fileReceiptId = sessionId && requestId && deliverChanges && result.changes.length
        ? await saveConversationFiles(host.stateDir, sessionId, requestId, result.changes, workspace.baseline.files,
            !target, target?.projectIdentity, receipt.changeSetId, appliedPaths, fileVersions, assertSessionLive).catch(() => undefined)
        : undefined;
      if (exitCode === 0 && !signal.aborted) warm?.renew();
      return {exitCode, ...receipt, workspace: {includedFiles: workspace.baseline.files.size, ...(fileReceiptId ? {fileReceiptId} : {}),
        ...(remainingChanges ? {remainingChanges} : {}), ...(target ? {} : {temporary: true as const}),
        excludedInputs, excludedOutputs: result.omitted}};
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

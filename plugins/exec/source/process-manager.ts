import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { confirmedSandboxProjectWrites, type PluginCommandSandbox, type RuntimeToolPathResolver, type SandboxCommandProcess, type SandboxWorkspaceReceipt } from "../../../src/plugin-sdk/index.js";
import { startCommandProcess } from "./command-process.js";
import { completedWorkspaceReceipt, sandboxFailureDiagnostics } from "./sandbox-diagnostics.js";
import { ExecProcessSlots } from "./process-slots.js";
import { ExecTerminalDelivery } from "./terminal-delivery.js";
import { createExecProcessOutput } from "./process-output.js";
import { createExecOutputStore } from "./output-store.js";
import {
  execOutputOwner,
  materializeExecOutput,
  type ExecOutputStore,
} from "./output-snapshot.js";

import { ExecPluginError, ExecStdinError } from "./errors.js";
import { assertSupportedShell } from "./shell-platform.js";
import type { ExecProcessSnapshot, ExecTerminationReason } from "./types.js";

type ManagedExecProcess = {
  processId: string;
  scope: string;
  child: SandboxCommandProcess;
  startedAt: number;
  awaitingDispatch: boolean;
  cursor: number;
  output: Awaited<ReturnType<typeof createExecProcessOutput>>;
  settling: boolean;
  settled: boolean;
  exitCode?: number;
  changeSetId?: string;
  appliedFiles?: number;
  workspace?: SandboxWorkspaceReceipt;
  sandboxWritebackWithheld?: ExecProcessSnapshot["sandboxWritebackWithheld"];
  terminationReason?: ExecTerminationReason;
  settlePromise: Promise<void>;
  resolveSettled: () => void;
  hardTimeout?: ReturnType<typeof setTimeout>;
  idleTimeout?: ReturnType<typeof setTimeout>;
  abortSignal?: AbortSignal;
  abortListener?: () => void;
  onDisposed?: (processId: string) => void;
  transitionTail: Promise<void>;
  terminalDelivery: ExecTerminalDelivery;
  waitInFlight: boolean;
};

export type ExecProcessManager = Readonly<{
  start(
    params: Readonly<{
      scope: string;
      shellCommand: string;
      stdin?: string;
      cwd: string;
      yieldAfterMs: number | null;
      idleTimeoutMs: number;
      hardTimeoutMs: number;
      abortSignal?: AbortSignal;
      disposalSignal?: AbortSignal;
      pathResolver?: RuntimeToolPathResolver;
      beforeStart?: () => Promise<void>;
      onDisposed?: (processId: string) => void;
      onStarted?: (processId: string, settled: Promise<void>) => void;
    }>,
  ): Promise<ExecProcessSnapshot>;
  wait(
    params: Readonly<{
      processId: string;
      scope: string;
      cursor: number;
      waitMs: number;
    }>,
  ): Promise<ExecProcessSnapshot>;
  cancel(
    params: Readonly<{
      processId: string;
      scope: string;
    }>,
  ): Promise<ExecProcessSnapshot>;
  release(processId: string, scope: string): Promise<void>;
  snapshotSettled(
    processId: string,
    scope: string,
  ): Readonly<{ cursor: number; snapshot: ExecProcessSnapshot }>;
}>;

export type ExecProcessDeliveryManager = ExecProcessManager &
  Readonly<{
    accept(snapshot: ExecProcessSnapshot, scope: string): Promise<void>;
    reject(snapshot: ExecProcessSnapshot, scope: string): Promise<void>;
  }>;

export function createExecProcessManager(
  store: ExecOutputStore = createExecOutputStore({
    stateDir: join(tmpdir(), "abot-exec"),
  }),
  sandbox?: PluginCommandSandbox,
): ExecProcessDeliveryManager {
  const processes = new Map<string, ManagedExecProcess>();
  const slots = new ExecProcessSlots();

  const unknownProcess = (): ExecPluginError =>
    new ExecPluginError(
      "unknown_exec_process",
      "The exec process is unknown to this plugin instance and session.",
    );

  const dispose = (managed: ManagedExecProcess): void => {
    processes.delete(managed.processId);
    managed.onDisposed?.(managed.processId);
  };

  const requestTermination = (
    managed: ManagedExecProcess,
    reason: ExecTerminationReason,
  ): void => {
    if (managed.settled || managed.terminationReason) return;
    managed.terminationReason = reason;
    managed.child.cancel();
    if (reason === "output_storage_failed") {
      // A failed sink cannot drain the pipes; close them so child close settles.
      managed.child.stdout.destroy();
      managed.child.stderr.destroy();
    }
  };

  const scheduleIdleTimeout = (
    managed: ManagedExecProcess,
    idleTimeoutMs: number,
  ): void => {
    if (managed.awaitingDispatch || managed.settling || managed.settled) return;
    if (managed.idleTimeout) clearTimeout(managed.idleTimeout);
    managed.idleTimeout = setTimeout(
      () => requestTermination(managed, "idle_timeout"),
      idleTimeoutMs,
    );
    managed.idleTimeout.unref?.();
  };

  const settle = async (
    managed: ManagedExecProcess,
    exitCode: number,
    fallbackReason: ExecTerminationReason,
  ): Promise<void> => {
    if (managed.settling || managed.settled) return;
    managed.settling = true;
    if (managed.hardTimeout) clearTimeout(managed.hardTimeout);
    if (managed.idleTimeout) clearTimeout(managed.idleTimeout);
    await managed.output.finish();
    managed.settled = true;
    if (managed.output.checkpoint().outputFailure)
      managed.terminationReason = "output_storage_failed";
    managed.terminationReason ??= fallbackReason;
    managed.exitCode =
      managed.terminationReason === "hard_timeout" ||
      managed.terminationReason === "idle_timeout"
        ? 124
        : managed.terminationReason === "cancelled" ||
            managed.terminationReason === "aborted"
          ? 130
          : managed.terminationReason === "output_storage_failed"
            ? -1
            : exitCode;
    if (managed.hardTimeout) clearTimeout(managed.hardTimeout);
    if (managed.idleTimeout) clearTimeout(managed.idleTimeout);
    if (managed.abortSignal && managed.abortListener) {
      managed.abortSignal.removeEventListener("abort", managed.abortListener);
    }
    managed.resolveSettled();
    if (managed.terminationReason === "aborted") {
      dispose(managed);
      return;
    }
  };

  const peekSnapshot = async (
    managed: ManagedExecProcess,
  ): Promise<ExecProcessSnapshot> => {
    managed.terminalDelivery.assertAvailable();
    const status = managed.settled ? "settled" : "running";
    const output = await managed.output.peek();
    if (output.outputFailure && !managed.settled) {
      requestTermination(managed, "output_storage_failed");
      await managed.settlePromise;
      return peekSnapshot(managed);
    }
    const snapshot = await materializeExecOutput(
      store,
      managed.scope,
      Object.freeze({
        processId: managed.processId,
        status,
        ...(status === "running" && managed.awaitingDispatch ? { queued: true as const } : {}),
        nextCursor: managed.cursor,
        ...(managed.exitCode === undefined
          ? {}
          : { exitCode: managed.exitCode }),
        ...(managed.changeSetId ? { changeSetId: managed.changeSetId } : {}),
        ...(managed.appliedFiles ? { appliedFiles: managed.appliedFiles } : {}),
        ...(managed.workspace ? { workspace: managed.workspace } : {}),
        ...(managed.sandboxWritebackWithheld ? { sandboxWritebackWithheld: managed.sandboxWritebackWithheld } : {}),
        ...output,
        ...(managed.terminationReason
          ? { terminationReason: managed.terminationReason }
          : {}),
        elapsedMs: Date.now() - managed.startedAt,
      }),
    );
    if (snapshot.outputFailure && !managed.settled) {
      requestTermination(managed, "output_storage_failed");
      await managed.settlePromise;
      return peekSnapshot(managed);
    }
    return managed.terminalDelivery.reserve(snapshot);
  };

  const waitForSettlement = async (
    managed: ManagedExecProcess,
    waitMs: number,
  ): Promise<void> => {
    if (managed.settled) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      managed.settlePromise,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, waitMs);
        timeout.unref?.();
      }),
    ]);
    if (timeout) clearTimeout(timeout);
  };

  const getScopedProcess = (
    processId: string,
    scope: string,
  ): ManagedExecProcess => {
    const managed = processes.get(processId);
    if (!managed || managed.scope !== scope) {
      throw unknownProcess();
    }
    return managed;
  };

  const withProcessTransition = async <T>(
    managed: ManagedExecProcess,
    operation: () => Promise<T> | T,
  ): Promise<T> => {
    const previous = managed.transitionTail;
    let releaseTransition: () => void = () => undefined;
    managed.transitionTail = new Promise<void>((resolve) => {
      releaseTransition = resolve;
    });
    await previous;
    try {
      if (processes.get(managed.processId) !== managed) throw unknownProcess();
      return await operation();
    } finally {
      releaseTransition();
    }
  };

  return Object.freeze({
    async start(params) {
      if (!sandbox) await assertSupportedShell();
      const processId = `exec_${randomUUID()}`;
      const slot = await slots.acquire(params);
      let output: ManagedExecProcess["output"];
      let child: SandboxCommandProcess;
      try {
        slot.assertLive();
        if (params.beforeStart) await params.beforeStart();
        await store.cleanupExpired();
        output = await createExecProcessOutput(
          store,
          execOutputOwner(params.scope, processId),
        );
        try {
          slot.assertLive();
          const timeoutMs = slot.remainingMs(params.hardTimeoutMs);
          if (!timeoutMs) throw new ExecPluginError("exec_hard_timeout", "The exec deadline expired before startup.");
          child = await startCommandProcess({
            command: params.shellCommand,
            ...(params.stdin !== undefined ? { stdin: params.stdin } : {}),
            cwd: params.cwd,
            timeoutMs,
            ...(slot.signal ? { signal: slot.signal } : {}),
          }, sandbox, params.pathResolver);
        } catch (error) {
          await output.dispose();
          throw error;
        }
      } catch (error) {
        slot.release();
        throw error;
      }
      let resolveSettled: () => void = () => undefined;
      const settlePromise = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      void settlePromise.then(slot.release);
      const managed: ManagedExecProcess = {
        processId,
        scope: params.scope,
        child,
        startedAt: Date.now(),
        awaitingDispatch: Boolean(child.dispatchReady),
        cursor: 1,
        output,
        settling: false,
        settled: false,
        settlePromise,
        resolveSettled,
        transitionTail: Promise.resolve(),
        terminalDelivery: new ExecTerminalDelivery(),
        waitInFlight: false,
        ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
        ...(params.onDisposed ? { onDisposed: params.onDisposed } : {}),
      };
      processes.set(managed.processId, managed);

      output.attach(
        child,
        () => scheduleIdleTimeout(managed, params.idleTimeoutMs),
        () => requestTermination(managed, "output_storage_failed"),
      );
      const streamsDrained = Promise.allSettled([
        finished(child.stdout, { cleanup: true, writable: false }),
        finished(child.stderr, { cleanup: true, writable: false }),
      ]);
      void child.completion.then(
        async (result) => {
          await streamsDrained;
          if (sandbox) managed.appliedFiles = confirmedSandboxProjectWrites(result);
          managed.changeSetId = result.changeSetId;
          if (result.workspace) managed.workspace = completedWorkspaceReceipt(result.workspace, Boolean(sandbox));
          return settle(managed, result.exitCode ?? -1, result.timedOut ? "hard_timeout" : "completed");
        },
        (error: unknown) => {
          if (sandbox) Object.assign(managed, sandboxFailureDiagnostics(error));
          if (error instanceof ExecStdinError) return settle(managed, -1, "stdin_failed");
          return settle(managed, -1, sandbox ? "sandbox_failed" : "spawn_failed");
        },
      );
      managed.hardTimeout = setTimeout(
        () => requestTermination(managed, "hard_timeout"),
        slot.remainingMs(params.hardTimeoutMs),
      );
      managed.hardTimeout.unref?.();
      // Waiting for the source lease consumes the hard deadline, never the idle allowance.
      if (child.dispatchReady) {
        void child.dispatchReady.then((started) => {
          if (!started || managed.terminationReason) return;
          managed.awaitingDispatch = false;
          scheduleIdleTimeout(managed, params.idleTimeoutMs);
        });
      } else {
        scheduleIdleTimeout(managed, params.idleTimeoutMs);
      }
      if (params.abortSignal) {
        managed.abortListener = () => requestTermination(managed, "aborted");
        if (params.abortSignal.aborted) managed.abortListener();
        else {
          params.abortSignal.addEventListener("abort", managed.abortListener, {
            once: true,
          });
        }
      }

      try {
        if (params.disposalSignal?.aborted) requestTermination(managed, "aborted");
        if (!managed.terminationReason) params.onStarted?.(managed.processId, managed.settlePromise);
      } catch (error) {
        requestTermination(managed, "aborted");
        await managed.settlePromise;
        throw error;
      }
      if (
        params.yieldAfterMs === null ||
        params.yieldAfterMs >= params.hardTimeoutMs
      ) {
        await managed.settlePromise;
      } else {
        await waitForSettlement(managed, slot.remainingMs(params.yieldAfterMs));
        // A cancelled startup has no live request to consume a running handle.
        if (managed.terminationReason === "aborted") await managed.settlePromise;
      }
      return peekSnapshot(managed);
    },

    async wait(params) {
      const managed = getScopedProcess(params.processId, params.scope);
      await withProcessTransition(managed, () => {
        managed.terminalDelivery.assertAvailable();
        if (managed.waitInFlight) {
          throw new ExecPluginError(
            "exec_wait_in_progress",
            "Another wait is already observing this exec process.",
          );
        }
        if (params.cursor !== managed.cursor) {
          throw new ExecPluginError(
            "stale_exec_process_cursor",
            `The exec cursor is stale; expected ${managed.cursor}.`,
          );
        }
        managed.waitInFlight = true;
        if (!managed.settled) managed.cursor += 1;
      });
      await waitForSettlement(managed, params.waitMs);
      return withProcessTransition(managed, () => {
        managed.waitInFlight = false;
        managed.terminalDelivery.assertAvailable();
        return peekSnapshot(managed);
      });
    },

    async cancel(params) {
      const managed = getScopedProcess(params.processId, params.scope);
      return withProcessTransition(managed, async () => {
        managed.terminalDelivery.assertAvailable();
        if (!managed.settled) {
          requestTermination(managed, "cancelled");
          await managed.settlePromise;
        }
        return peekSnapshot(managed);
      });
    },

    snapshotSettled(processId, scope) {
      const managed = getScopedProcess(processId, scope);
      if (
        !managed.settled ||
        managed.waitInFlight ||
        managed.terminalDelivery.isClaimed
      )
        throw new Error("exec_snapshot_not_quiescent");
      return Object.freeze({
        cursor: managed.cursor,
        snapshot: Object.freeze({
          processId,
          status: "settled" as const,
          ...(managed.exitCode === undefined
            ? {}
            : { exitCode: managed.exitCode }),
          ...(managed.changeSetId ? { changeSetId: managed.changeSetId } : {}),
          ...(managed.appliedFiles ? { appliedFiles: managed.appliedFiles } : {}),
          ...(managed.workspace ? { workspace: managed.workspace } : {}),
          ...(managed.sandboxWritebackWithheld ? { sandboxWritebackWithheld: managed.sandboxWritebackWithheld } : {}),
          ...managed.output.checkpoint(),
          ...(managed.terminationReason
            ? { terminationReason: managed.terminationReason }
            : {}),
          elapsedMs: Date.now() - managed.startedAt,
        }),
      });
    },
    async accept(snapshot, scope) {
      // Abort already releases its process; preserve its terminal receipt.
      const wasReleasedAfterAbort =
        snapshot.terminationReason === "aborted" &&
        !processes.has(snapshot.processId);
      if (wasReleasedAfterAbort) return;
      const managed = getScopedProcess(snapshot.processId, scope);
      await withProcessTransition(managed, async () => {
        managed.terminalDelivery.assertOwner(snapshot);
        if (snapshot.nextCursor !== managed.cursor) {
          throw new ExecPluginError(
            "stale_exec_process_cursor",
            "The output receipt no longer matches the current exec cursor.",
          );
        }
        await managed.output.accept(snapshot);
        managed.terminalDelivery.accept(snapshot);
      });
    },
    async reject(snapshot, scope) {
      const managed = processes.get(snapshot.processId);
      if (!managed) return;
      if (managed.scope !== scope) throw unknownProcess();
      await withProcessTransition(managed, () => {
        managed.terminalDelivery.reject(snapshot);
      });
    },
    async release(processId, scope) {
      const managed = processes.get(processId);
      if (!managed) return;
      if (managed.scope !== scope) {
        throw unknownProcess();
      }
      await withProcessTransition(managed, () => {
        if (managed.settled) dispose(managed);
      });
    },
  });
}

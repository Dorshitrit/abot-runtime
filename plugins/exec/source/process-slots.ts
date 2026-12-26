import { ExecPluginError } from "./errors.js";

const MAX_ACTIVE_PROCESSES_PER_SCOPE = 4;

type SessionSlots = {
  active: number;
  waiting: Set<() => boolean>;
};

type StartLimits = Readonly<{
  scope: string;
  hardTimeoutMs: number;
  yieldAfterMs: number | null;
  abortSignal?: AbortSignal;
  disposalSignal?: AbortSignal;
}>;

function capacityExpired() {
  return new ExecPluginError(
    "exec_process_limit_reached",
    "No exec process slot became available in time. This command did not start.",
  );
}

function assertExecStartLive(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new ExecPluginError("exec_aborted", "The exec request was aborted before starting.");
  }
}

function startupSignal({ abortSignal, disposalSignal }: StartLimits) {
  if (!abortSignal) return disposalSignal;
  if (!disposalSignal) return abortSignal;
  return AbortSignal.any([abortSignal, disposalSignal]);
}

/** One queue per session in this process manager. A slot covers startup through settlement. */
export class ExecProcessSlots {
  private readonly sessions = new Map<string, SessionSlots>();

  async acquire(limits: StartLimits) {
    const { scope, hardTimeoutMs, yieldAfterMs } = limits;
    const signal = startupSignal(limits);
    assertExecStartLive(signal);
    const slots = this.sessions.get(scope) ?? { active: 0, waiting: new Set<() => boolean>() };
    this.sessions.set(scope, slots);
    let queuedAt: number | undefined;
    if (slots.active < MAX_ACTIVE_PROCESSES_PER_SCOPE) {
      slots.active++;
    } else {
      // Long-lived children may need exec_wait or exec_cancel from the next decision.
      queuedAt = performance.now();
      const budget = Math.min(hardTimeoutMs, yieldAfterMs ?? hardTimeoutMs);
      await waitForSlot(slots, queuedAt + budget, signal);
    }
    let released = false;
    return {
      signal,
      assertLive: () => assertExecStartLive(signal),
      remainingMs(limit: number) {
        if (queuedAt === undefined) return limit;
        return Math.max(0, Math.ceil(queuedAt + limit - performance.now()));
      },
      release: () => {
        if (released) return;
        released = true;
        // Hand off directly. New arrivals cannot take a slot promised to an older waiter.
        for (const grant of slots.waiting) {
          if (grant()) return;
        }
        slots.active--;
        if (slots.active === 0) this.sessions.delete(scope);
      },
    };
  }
}

function waitForSlot(slots: SessionSlots, deadline: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      slots.waiting.delete(grant);
    };
    const abort = () => {
      cleanup();
      reject(new ExecPluginError("exec_aborted", "The queued exec request was aborted."));
    };
    const expire = () => {
      cleanup();
      reject(capacityExpired());
    };
    const grant = () => {
      if (performance.now() >= deadline) {
        expire();
        return false;
      }
      cleanup();
      resolve();
      return true;
    };
    const timer = setTimeout(expire, Math.ceil(deadline - performance.now()));
    slots.waiting.add(grant);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

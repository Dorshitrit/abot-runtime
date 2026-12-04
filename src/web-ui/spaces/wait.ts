import { performance } from "node:perf_hooks";

/** Events wake same-server readers immediately. Periodic reads also see other Web UI processes. */
export class SpaceMessageWaits {
  private readonly pending = new Set<() => void>();
  private readonly present = new Map<string, number>();
  private revision = 0;

  changed(): void {
    this.revision++;
    for (const wake of this.pending) wake();
  }

  projectPresence(state: Record<string, unknown>): Record<string, unknown> {
    const { space, discussion, activeDiscussionId, members } = state;
    if (!this.present.size || !space || typeof space !== "object" || !("id" in space) ||
        !discussion || typeof discussion !== "object" || !("id" in discussion) ||
        discussion.id !== activeDiscussionId || !Array.isArray(members)) return state;
    return { ...state, members: members.map(member => {
      const waiting = member.status === "joined" && this.present.has(JSON.stringify([space.id, discussion.id, member.id]));
      return waiting ? { ...member, status: "waiting" } : member;
    }) };
  }

  private register(result: Record<string, unknown>): () => void {
    const { spaceId, discussionId, participantId } = result;
    if (typeof spaceId !== "string" || typeof discussionId !== "string" || typeof participantId !== "string") return () => {};
    const key = JSON.stringify([spaceId, discussionId, participantId]);
    this.present.set(key, (this.present.get(key) ?? 0) + 1);
    return () => {
      const remaining = (this.present.get(key) ?? 1) - 1;
      if (remaining) this.present.set(key, remaining);
      else this.present.delete(key);
    };
  }

  async readUntilChange(
    read: () => Promise<Record<string, unknown>>,
    seconds: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const deadline = performance.now() + seconds * 1000;
    let unregister: (() => void) | undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        const checkedRevision = this.revision;
        const result = await read();
        if (result.stopped || (Array.isArray(result.messages) && result.messages.length)) return result;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return result;
        if (this.revision !== checkedRevision) continue;
        unregister ??= this.register(result);
        await this.nextNotification(Math.min(remaining, 1000), signal);
      }
    } finally {
      unregister?.();
    }
  }

  private nextNotification(milliseconds: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        this.pending.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, milliseconds);
      timer.unref();
      this.pending.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }
}

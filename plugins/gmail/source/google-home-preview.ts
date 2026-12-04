import type * as connection from "../account/connection.cjs";
import type { getGmailAccessToken } from "../account/oauth.cjs";
import type { readHomeInbox } from "./home-inbox.js";

type ReadContext = Parameters<typeof readHomeInbox>[0];
type Projection<T> = (context: ReadContext) => Promise<T>;
type PreviewStore = Pick<typeof connection, "withConnection" | "readConnectionIdentity" | "observeConnectionIdentity">;
const REUSE_MS = 5 * 60_000;

export function createGoogleHomePreview<T>(root: string, lifetime: AbortSignal, store: PreviewStore,
  getToken: typeof getGmailAccessToken, fetchImpl: typeof fetch, projectPreview: Projection<T>) {
  let cached: { identity: string; expiresAt: number; result: Promise<T> } | undefined;
  let expiry: NodeJS.Timeout | undefined;
  let unobserve: (() => void) | undefined;

  function clear() {
    clearTimeout(expiry);
    unobserve?.();
    unobserve = undefined;
    cached = undefined;
  }
  lifetime.addEventListener("abort", clear, { once: true });

  function discardRetired() {
    if (!cached) return;
    try { if (store.readConnectionIdentity(root) === cached.identity) return; }
    catch { /* Unverifiable private state also retires the preview. */ }
    clear();
  }

  function read<R>(identity: string, caller: AbortSignal | undefined, project: Projection<R>) {
    const signals = [lifetime, AbortSignal.timeout(30_000)];
    if (caller) signals.push(caller);
    return store.withConnection(root, identity, AbortSignal.any(signals), async (credentials, signal, assertCurrent) => {
      const token = await getToken(credentials, signal, fetchImpl);
      assertCurrent();
      return project({ token, signal, assertCurrent, fetchImpl });
    });
  }

  function preview(identity: string, caller?: AbortSignal) {
    const signal = caller ? AbortSignal.any([lifetime, caller]) : lifetime;
    // Every viewer, including cache hits, must still pass the current local grant and ACL checks.
    return store.withConnection(root, identity, signal, () => {
      const now = performance.now();
      if (cached?.identity === identity && now < cached.expiresAt) return cached.result;
      clear();
      // The grant owns this work. Closing one viewer cancels only its wait.
      // Remember failures for the same interval so navigation cannot repeatedly retry Google.
      const result = read(identity, undefined, projectPreview);
      cached = { identity, result, expiresAt: now + REUSE_MS };
      unobserve = store.observeConnectionIdentity(root, discardRetired);
      expiry = setTimeout(clear, REUSE_MS);
      expiry.unref();
      return result;
    });
  }
  return { preview, read, discardRetired };
}

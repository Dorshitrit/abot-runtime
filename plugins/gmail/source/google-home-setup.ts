import type * as accountTypes from "../account/connection.cjs";
import type { authorizeGmail, readDesktopClient } from "../account/oauth.cjs";

type AccountStore = Pick<typeof accountTypes, "beginConnect" | "cancelPendingConnect" | "completeConnect" | "disconnect" | "inspectConnection" | "isPendingConnect">;
type SetupOptions = {
  product: string;
  setupUrl: string;
  store: AccountStore;
  discardRetiredPreview?: () => void;
  readDesktopClient: typeof readDesktopClient;
  authorize: typeof authorizeGmail;
  HomeError: new (httpStatus: number, message: string) => Error;
  toHomeError: (error: unknown) => Error;
};

type Phase = "idle" | "pending" | "failed";
type Attempt = { id: string; controller: AbortController; phase: Phase; error?: string };

export function createGoogleHomeSetup(root: string, lifetime: AbortSignal, options: SetupOptions) {
  const { product, store, authorize, HomeError } = options;
  async function safe<T>(action: () => Promise<T>) {
    try { return await action(); }
    catch (error) { throw options.toHomeError(error); }
  }
  function parseHomeClient(value: unknown) {
    try { return options.readDesktopClient(value); }
    catch { throw new HomeError(400, "Choose the Desktop app JSON downloaded from your personal Google Cloud project."); }
  }
  let current: Attempt | undefined;
  // Sequence account transitions, but never hold this queue while waiting for user consent.
  let mutations: Promise<unknown> = Promise.resolve();
  function transition<T>(change: () => Promise<T>): Promise<T> {
    const updated = mutations.then(() => safe(change));
    mutations = updated.catch(() => {});
    return updated;
  }

  function requireAttempt(id: string) {
    if (!current || current.id !== id) throw new HomeError(409, `This ${product} sign-in attempt is no longer current.`);
    return current;
  }

  function runAuthorization(attempt: Attempt, client: ReturnType<typeof readDesktopClient>) {
    const signal = AbortSignal.any([lifetime, attempt.controller.signal, AbortSignal.timeout(5 * 60_000)]);
    const interval = setInterval(() => {
      try { if (!store.isPendingConnect(root, attempt.id)) attempt.controller.abort(); }
      catch { attempt.controller.abort(); }
    }, 250);
    interval.unref();
    return new Promise<string>((resolveUrl, rejectUrl) => {
      async function finish() {
        try {
          const credentials = await authorize(client, { signal, showAuthorization: resolveUrl });
          signal.throwIfAborted();
          await store.completeConnect(root, attempt.id, credentials, signal);
          options.discardRetiredPreview?.();
          attempt.phase = "idle";
        } catch (error) {
          const failure = signal.aborted
            ? new HomeError(409, `${product} sign-in was cancelled or timed out.`)
            : options.toHomeError(error);
          attempt.phase = "failed";
          attempt.error = failure.message;
          rejectUrl(failure);
          await store.cancelPendingConnect(root, attempt.id);
        } finally {
          clearInterval(interval);
        }
      }
      void finish().catch(() => {});
    });
  }

  async function connect(value: unknown) {
    const started = await transition(async () => {
      lifetime.throwIfAborted();
      const client = parseHomeClient(value);
      if (current?.phase === "pending") throw new HomeError(409, `A ${product} sign-in is already in progress.`);
      const id = await store.beginConnect(root);
      const attempt: Attempt = { id, controller: new AbortController(), phase: "pending" };
      current = attempt;
      return { id, url: runAuthorization(attempt, client) };
    });
    return { attemptId: started.id, authorizationUrl: await started.url };
  }

  async function status(attemptId?: string) {
    return safe(async () => {
      const attempt = attemptId === undefined ? current : requireAttempt(attemptId);
      const phase = attempt?.phase ?? "idle";
      const error = attempt?.error;
      const account = await store.inspectConnection(root);
      options.discardRetiredPreview?.();
      if (attemptId !== undefined) requireAttempt(attemptId);
      return { ...account, setupUrl: options.setupUrl, phase, ...(error ? {error} : {}) };
    });
  }

  function cancel(id: string) {
    return transition(async () => {
      const attempt = requireAttempt(id);
      if (attempt.phase !== "pending") throw new HomeError(409, `This ${product} sign-in attempt already finished.`);
      attempt.controller.abort();
      await store.cancelPendingConnect(root, attempt.id);
      current = undefined;
    });
  }

  function disconnectLocal(expectedIdentity?: string) {
    return transition(async () => {
      await store.disconnect(root, expectedIdentity);
      options.discardRetiredPreview?.();
      current?.controller.abort();
      current = undefined;
    });
  }

  return { connect, status: () => status(), attempt: (id: string) => status(id), cancel, disconnect: disconnectLocal };
}

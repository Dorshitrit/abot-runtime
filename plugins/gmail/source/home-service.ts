import store from "../account/connection.cjs";
import { authorizeGmail, getGmailAccessToken } from "../account/oauth.cjs";
import { createGoogleHomePreview } from "./google-home-preview.js";
import { GmailHomeError, homeError } from "./home-error.js";
import { GmailDecisionError } from "./gmail-elicitation.js";
import { hasGmailIdentifier } from "./gmail-content-screen.js";
import { GmailMcpError } from "./gmail-read-errors.js";
import { findHomeReview, presentHomeReview, runHomeRead } from "./home-read-approval.js";
import { createHomeSetup } from "./home-setup.js";

async function homeResult<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof GmailDecisionError) throw new GmailHomeError(error.code === "decision_unavailable" ? 409 : 502, error.message);
    if (error instanceof Error && error.message === "gmail_approval_unavailable")
      throw new GmailHomeError(409, "This Gmail request expired or has already been handled. Refresh Home to see the current request.");
    throw homeError(error);
  }
}

export function createGmailHomeService(root: string, options: { authorize?: typeof authorizeGmail; fetchImpl?: typeof fetch } = {}) {
  const lifetime = new AbortController();
  const fetchImpl = options.fetchImpl ?? fetch;
  type SavedReview = Awaited<ReturnType<typeof findHomeReview>>;

  function createReader(identity: string, saved?: SavedReview) {
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const reader = createGoogleHomePreview(root, signal, store, getGmailAccessToken, fetchImpl, context => {
      const approved = saved;
      saved = undefined;
      return runHomeRead(root, identity, "inbox", context, approved);
    });
    return { ...reader, identity, ref: saved?.ref, controller };
  }

  let active: ReturnType<typeof createReader> | undefined;
  function readerFor(identity: string, approved?: SavedReview) {
    if (active?.identity === identity && (!approved || active.ref === approved.ref)) return active;
    active?.controller.abort();
    active = createReader(identity, approved);
    return active;
  }
  function read(identity: string, target: string, signal?: AbortSignal) {
    const viewer = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    return store.withConnection(root, identity, viewer, async (_grant, current, assertCurrent) => {
      const pending = await findHomeReview(root, identity, target);
      assertCurrent();
      if (pending && !pending.approvedChoice) return presentHomeReview(pending.ref, pending.record);
      if (target === "inbox") return readerFor(identity, pending).preview(identity, current);
      return readerFor(identity).read(identity, current, context => runHomeRead(root, identity, target, context, pending));
    });
  }

  const setup = createHomeSetup(root, lifetime.signal, options.authorize, () => active?.discardRetired());
  return {
    ...setup,
    inbox: (identity: string, signal?: AbortSignal) => homeResult(() => read(identity, "inbox", signal)),
    message: (identity: string, threadId: string, messageId: string, signal?: AbortSignal) => homeResult(() => {
      if (!hasGmailIdentifier(threadId) || !hasGmailIdentifier(messageId)) throw new GmailMcpError("invalid_input");
      return read(identity, "message/" + threadId + "/" + messageId, signal);
    }),
    dispose: () => lifetime.abort(),
  };
}

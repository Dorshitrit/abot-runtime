import type { SessionStore } from "../ports.js";

export type RequestSessionStore = Pick<
  SessionStore,
  | "appendMessage"
  | "appendContextEntry"
  | "appendRequestEvent"
  | "compareAndSwapSessionMemoryCheckpoint"
  | "getOrCreateSession"
  | "startRequestStream"
  | "upsertArtifactPaths"
  | "updateSessionTitle"
  | "requestLifecycle"
> & Partial<Pick<SessionStore, "getSessionById" | "sessionHistory">>;

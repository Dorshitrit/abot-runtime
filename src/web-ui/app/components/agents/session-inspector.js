import { workSessionStatus } from "./conversation.js";
import { createSessionRestore } from "../../controllers/session-restore.js";

export function createSessionInspector({ client, view, getScope, documentRoot }) {
  let open = null;
  let recovery;
  function restoreScope() {
    if (!open?.session || open.session.sessionId !== open.id) return;
    if (!client.supportsAgents?.() || !client.loadRestorePoints) return;
    const { selected, environment } = getScope();
    if (!selected || selected !== open.agent || environment !== open.environment) return;
    return { agentId: selected, environmentId: environment, sessionId: open.id };
  }
  function restore() {
    if (!restoreScope()) return;
    recovery ??= createSessionRestore({ host: documentRoot.body, documentRoot, client,
      getScope: restoreScope, isWorkFolder: () => !open?.session?.project });
    return recovery.open();
  }
  function close() {
    recovery?.close();
    open = null;
    view.session(null);
  }
  async function refresh(detail) {
    const entry = open;
    if (!entry || entry.pending || !detail) return;
    const session = detail.sessions?.find((item) => item.sessionId === entry.id);
    if (!session) { close(); return; }
    const attempt = detail.attempts?.findLast((item) => item.request.sessionId === entry.id);
    const status = workSessionStatus(session.status ? session : attempt);
    // A terminal receipt is immutable. Reused sessions have a new attempt identity.
    const receipt = session.settledAttemptId ?? (attempt?.status === "settled" ? attempt.id : "");
    if (receipt && entry.receipt === receipt) return;
    const label = session.purpose?.trim() || "Work session";
    const show = (value) => view.session({ label, status, ...value, canRestore: Boolean(restoreScope()) });
    if (!entry.loaded) show({ loading: true });
    entry.pending = true;
    try {
      const result = await client.getAgentSession(entry.agent, entry.id, entry.environment);
      if (open !== entry) return;
      entry.loaded = true;
      entry.session = result.session;
      recovery?.syncScope();
      entry.receipt = result.session ? receipt : "";
      show({ session: result.session });
    } catch {
      if (open === entry) show({ session: entry.session, error: "Couldn’t load the latest session history." });
    } finally { entry.pending = false; }
  }
  return {
    close, refresh, restore, closeRestore: () => recovery?.close(), active: () => Boolean(open),
    async show(id, detail) {
      recovery?.close();
      const { selected: agent, environment } = getScope();
      open = { id, agent, environment, pending: false, loaded: false, receipt: "" };
      await refresh(detail);
    },
  };
}

function verifiedAccess(value) {
  if (typeof value?.enabled !== "boolean" || !Number.isSafeInteger(value.revision) || value.revision < 0)
    throw new Error("Invalid table access response.");
  return value;
}

// Access has its own revision and lifecycle. Refreshing it must never replace a table draft.
export function createTablesAccessController({ client, getEnvironmentId, render }) {
  let scope;
  let hideTimer;
  const writes = new Map();
  const current = target => scope === target && target.environment === getEnvironmentId();

  function confirmHomeAccess(target) {
    target.homeFeedback = "enabled";
    hideTimer = setTimeout(() => {
      if (!current(target)) return;
      target.homeFeedback = undefined;
      render(target);
    }, 5000);
  }

  async function read(target, notice = "") {
    target.busy = "reading";
    target.notice = notice;
    render(target);
    try {
      // A user can return to this environment while a previous save is still pending.
      const priorWrite = writes.get(target.environment);
      if (priorWrite) await priorWrite.catch(() => {});
      if (!current(target)) return;
      const result = await client.getTableAccess(target.environment);
      if (!current(target)) return;
      target.access = verifiedAccess(result);
      if (!notice && (!target.access.enabled || target.homeFeedback === "error")) {
        clearTimeout(hideTimer);
        target.homeFeedback = undefined;
      }
    } catch {
      if (!current(target)) return;
      target.access = undefined;
      target.notice = "Couldn’t verify agent access. Reload to check the current setting.";
    } finally {
      if (current(target)) {
        target.busy = "";
        render(target);
      }
    }
  }

  function refresh(visible) {
    const environment = visible ? getEnvironmentId() : "";
    if (scope?.environment !== environment) clearTimeout(hideTimer);
    if (!environment) {
      scope = undefined;
      render({});
      return;
    }
    if (scope?.environment !== environment) scope = { environment };
    if (!scope.busy) return read(scope);
  }

  async function change(enabled, source = "tables") {
    const target = scope;
    if (!target?.access || target.busy || !current(target) || enabled === target.access.enabled) return;
    clearTimeout(hideTimer);
    target.homeFeedback = source === "home" ? "saving" : undefined;
    target.busy = "saving";
    target.notice = "";
    render(target);
    try {
      const request = client.setTableAccess(enabled, target.access.revision, target.environment);
      writes.set(target.environment, request);
      const result = await request;
      if (!current(target)) return;
      target.access = verifiedAccess(result);
      target.homeFeedback = undefined;
      if (source === "home" && target.access.enabled) confirmHomeAccess(target);
    } catch (error) {
      if (!current(target)) return;
      target.homeFeedback = source === "home" ? "error" : undefined;
      target.access = undefined;
      const notice = error?.status === 409 ? "Access changed elsewhere. Check the current setting."
        : "Couldn’t confirm the change. Check the current setting.";
      return read(target, notice);
    } finally {
      writes.delete(target.environment);
    }
    if (current(target)) {
      target.busy = "";
      render(target);
    }
  }

  return { refresh, change };
}

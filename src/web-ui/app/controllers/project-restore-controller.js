function scopeKey(scope) {
  if (!scope?.environmentId || !scope.sessionId) return "";
  return JSON.stringify([scope.environmentId, scope.agentId, scope.sessionId]);
}

function initialState() {
  return { open: false, captureFailed: false, busy: "", points: [], pointId: "", files: [], selected: [], preview: null, message: "" };
}

export function createProjectRestoreController({ client, getScope, render, getCaptureFailure, onApplied }) {
  let state = initialState();
  let owner = "";
  let version = 0;
  let abort;
  function update(change) {
    state = { ...state, ...change };
    render(state);
  }
  function close() {
    version++;
    abort?.abort();
    owner = "";
    state = initialState();
    render(state);
  }
  function current(versionAtStart) {
    return version === versionAtStart && state.open && owner === scopeKey(getScope());
  }
  function scopeInput() {
    const { environmentId, sessionId, agentId } = getScope();
    return { environmentId, sessionId, ...(agentId === undefined ? {} : { agentId }) };
  }
  function start(busy, change = {}) {
    abort?.abort();
    abort = new AbortController();
    const id = ++version;
    update({ busy, message: "", ...change });
    return id;
  }
  function reportFailure(error, fallback) {
    update({ busy: "", preview: null, message: error?.message || fallback });
  }
  async function open() {
    if (!scopeKey(getScope()) || state.open) return;
    owner = scopeKey(getScope());
    const id = start("points", { open: true, captureFailed: getCaptureFailure() });
    try {
      const points = await client.loadRestorePoints({ ...scopeInput(), signal: abort.signal });
      if (current(id)) update({ points, busy: "", message: points.length ? "" : "No saved restore points for this conversation." });
    } catch (error) { if (current(id)) reportFailure(error, "Could not load restore points."); }
  }
  async function choosePoint(pointId) {
    if (!current(version) || state.busy === "apply") return;
    if (!state.points.some(point => point.id === pointId)) return;
    const id = start("files", { pointId, files: [], selected: [], preview: null });
    try {
      const files = await client.loadRestoreFiles({ ...scopeInput(), pointId, signal: abort.signal });
      if (current(id)) update({ files, busy: "", message: files.length ? "" : "No files are available from this point." });
    } catch (error) { if (current(id)) reportFailure(error, "Could not load saved files."); }
  }
  function toggleFile(fileId, checked) {
    if (!current(version) || state.busy || !state.files.some(file => file.id === fileId)) return;
    const ids = new Set(state.selected);
    if (checked) ids.add(fileId);
    else ids.delete(fileId);
    if (ids.size > 32) return;
    update({ selected: [...ids], preview: null, message: "" });
  }
  async function preview(stale = false) {
    if (!current(version) || state.busy || !state.selected.length) return;
    const id = start("preview", { preview: null });
    try {
      const result = await client.previewRestoreFiles({ ...scopeInput(), pointId: state.pointId, fileIds: [...state.selected], signal: abort.signal });
      if (current(id)) update({ preview: result, busy: "",
        message: stale ? "The files changed. Review the updated preview before confirming again." : "" });
    } catch (error) { if (current(id)) reportFailure(error, "Could not preview the selected files."); }
  }
  async function confirm() {
    if (!current(version) || state.busy || !state.preview) return;
    if (!canConfirmRestore(state.preview)) return;
    const selection = { ...scopeInput(), pointId: state.pointId, fileIds: [...state.selected], revision: state.preview.revision };
    const id = start("apply", { preview: null });
    try {
      const result = await client.applyRestoreFiles(selection);
      if (!current(id)) return;
      const failed = new Set(result.failed);
      const names = state.files.filter(file => failed.has(file.id)).map(file => file.path);
      const counts = [result.applied.length + " restored", result.unchanged.length + " already matched"];
      if (names.length) counts.push("Could not restore " + names.join(", "));
      update({ busy: "", selected: result.failed, message: counts.join(". ") + "." });
      if (result.applied.length) onApplied?.();
    } catch (error) {
      if (!current(id)) return;
      if (error?.code === "restore_folder_busy")
        return reportFailure(error, "Wait for the command to finish and preview again.");
      if (error?.status === 409) {
        update({ busy: "" });
        await preview(true);
        return;
      }
      update({ busy: "", message: "The restore result could not be confirmed. Preview the files again to check their current state." });
    }
  }
  function syncScope() {
    if (!state.open) return;
    if (owner !== scopeKey(getScope())) { close(); return; }
    const captureFailed = getCaptureFailure();
    if (captureFailed !== state.captureFailed) update({ captureFailed });
  }
  return { open, close, syncScope, choosePoint, toggleFile, preview, confirm };
}

export function canConfirmRestore(preview) {
  if (!preview || preview.files.some(file => file.action === "unavailable")) return false;
  return preview.files.some(file => ["create", "replace", "delete"].includes(file.action));
}

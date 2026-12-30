const actions = new Set(["create", "replace", "delete", "unchanged", "unavailable"]);

function hasIdentifier(value) {
  return typeof value === "string" && value.length > 0;
}
function hasByteCount(value) {
  return value === null || Number.isSafeInteger(value) && value >= 0;
}
function hasFileReference(file) {
  return hasIdentifier(file?.id) && hasIdentifier(file.path);
}
function matchesSelection(returned, selected) {
  return returned.length === selected.length && new Set(returned).size === selected.length
    && returned.every(id => selected.includes(id));
}
function hasPreviewFile(file) {
  if (!hasFileReference(file) || !actions.has(file.action)) return false;
  if (!hasByteCount(file.currentBytes) || !hasByteCount(file.savedBytes)) return false;
  return file.patch === undefined || typeof file.patch === "string";
}

export function createProjectRestoreRequests({ requestApi, getConfig }) {
  function path(input, action = "", pointId) {
    if (getConfig && getConfig()?.backend !== "runtime") throw new Error("Restore points require the local Runtime backend.");
    const query = new URLSearchParams({ environment: input.environmentId, sessionId: input.sessionId });
    if (pointId) query.set("pointId", pointId);
    if (input.agentId === undefined) return "/chat/project-changes/restore-points" + action + "?" + query;
    if (!hasIdentifier(input.agentId)) throw new Error("Choose an Agent work session.");
    query.set("agentId", input.agentId);
    return "/agents/work-folder-restore-points" + action + "?" + query;
  }
  async function loadRestorePoints(input) {
    const data = await requestApi(path(input), { signal: input.signal });
    if (data?.ok !== true || !Array.isArray(data.points) || !data.points.every(point =>
      hasIdentifier(point?.id) && typeof point.createdAt === "string" && Number.isFinite(new Date(point.createdAt).getTime())
      && ["complete", "partial"].includes(point.status) && Number.isSafeInteger(point.skipped) && point.skipped >= 0
      && Number.isSafeInteger(point.fileCount) && point.fileCount >= 0))
      throw new Error("Invalid restore point list.");
    return data.points;
  }
  async function loadRestoreFiles(input) {
    const data = await requestApi(path(input, "/files", input.pointId), { signal: input.signal });
    if (data?.ok !== true || !Array.isArray(data.files) || !data.files.every(hasFileReference))
      throw new Error("Invalid restore file list.");
    return data.files;
  }
  async function previewRestoreFiles(input) {
    const data = await requestApi(path(input, "/preview"), { method: "POST", signal: input.signal,
      body: JSON.stringify({ pointId: input.pointId, fileIds: input.fileIds }) });
    const preview = data?.preview;
    if (data?.ok !== true || !hasIdentifier(preview?.revision) || !Array.isArray(preview.files)
      || !preview.files.every(hasPreviewFile) || !matchesSelection(preview.files.map(file => file.id), input.fileIds))
      throw new Error("Invalid restore preview.");
    return preview;
  }
  async function applyRestoreFiles(input) {
    const data = await requestApi(path(input, "/apply"), { method: "POST",
      body: JSON.stringify({ pointId: input.pointId, fileIds: input.fileIds, revision: input.revision, confirmed: true }) });
    const result = data?.result;
    if (data?.ok !== true || !Array.isArray(result?.applied) || !Array.isArray(result.unchanged)
      || !Array.isArray(result.failed) || !matchesSelection([...result.applied, ...result.unchanged, ...result.failed], input.fileIds))
      throw new Error("The restore result could not be verified. Refresh to check the current files.");
    return result;
  }
  return { loadRestorePoints, loadRestoreFiles, previewRestoreFiles, applyRestoreFiles };
}

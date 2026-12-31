export function createLongTermMemoryRequests({
  requestApi,
  getConfig,
  getEnvironmentId,
  environmentQuery,
  onMemoryDeleted = async () => {},
}) {
  return Object.freeze({
    supportsSessionMemories: () => getConfig?.()?.backend === "runtime",
    listSessionMemories({ environmentId = getEnvironmentId(), sessionId, signal }) {
      return requestApi(
        `/chat/sessions/${encodeURIComponent(sessionId)}/memories?environment=${environmentQuery(environmentId)}`,
        { signal, cache: "no-store" },
      );
    },

    loadLongTermMemoryStatus(environmentId = getEnvironmentId(), { includeUsage = false } = {}) {
      return requestApi(
        `/runtime/memory?environment=${environmentQuery(environmentId)}${includeUsage ? "&usage=1" : ""}`,
        { cache: "no-store" },
      );
    },

    discoverLongTermMemoryModels({
      environmentId = getEnvironmentId(),
      providerId,
    }) {
      return requestApi(
        `/runtime/memory/models?environment=${environmentQuery(
          environmentId,
        )}&provider=${encodeURIComponent(providerId)}`,
      );
    },

    enableLongTermMemory({
      environmentId = getEnvironmentId(),
      providerId,
      model,
      profileId,
      emitClientEvents,
    }) {
      return requestApi("/runtime/memory/enable", {
        method: "POST",
        body: JSON.stringify({
          environment: environmentId,
          providerId,
          model,
          profileId,
          emitClientEvents,
        }),
      });
    },

    saveMemoryEmbeddingConnection(input, environmentId = getEnvironmentId()) {
      return requestApi(
        `/runtime/memory/connection?environment=${environmentQuery(environmentId)}`,
        { method: "POST", body: JSON.stringify(input) },
      );
    },

    saveMemoryEmbeddingProfile(input, environmentId = getEnvironmentId()) {
      return requestApi("/runtime/memory/profiles", {
        method: "POST",
        body: JSON.stringify({ ...input, environment: environmentId }),
      });
    },

    removeMemoryEmbeddingProfile({ profileId }, environmentId = getEnvironmentId()) {
      return requestApi("/runtime/memory/profiles", {
        method: "DELETE",
        body: JSON.stringify({ profileId, environment: environmentId }),
      });
    },

    disableLongTermMemory(environmentId = getEnvironmentId()) {
      return requestApi("/runtime/memory/disable", {
        method: "POST",
        body: JSON.stringify({ environment: environmentId }),
      });
    },

    listLongTermMemories({
      environmentId = getEnvironmentId(),
      limit = 20,
      offset = 0,
      origin,
      signal,
    } = {}) {
      return requestApi(
        memoryRecordsPath({ environmentId, limit, offset, origin }),
        signal ? { signal } : {},
      );
    },

    searchLongTermMemories({
      environmentId = getEnvironmentId(),
      query,
      limit = 20,
      offset = 0,
      signal,
    }) {
      return requestApi(
        memoryRecordsPath({ environmentId, limit, offset, query }),
        signal ? { signal } : {},
      );
    },

    createLongTermMemory({
      environmentId = getEnvironmentId(),
      content,
      tags,
    }) {
      return requestApi("/runtime/memory/records", {
        method: "POST",
        body: JSON.stringify({ environment: environmentId, content, tags }),
      });
    },

    promoteLearningCandidate({ environmentId = getEnvironmentId(), id, revision }) {
      return requestApi(`/runtime/memory/candidates/${encodeURIComponent(id)}/promote`, {
        method: "POST", body: JSON.stringify({ environment: environmentId, revision }),
      });
    },

    deleteLearningCandidate({ environmentId = getEnvironmentId(), id, revision }) {
      return requestApi(`/runtime/memory/candidates/${encodeURIComponent(id)}`, {
        method: "DELETE", body: JSON.stringify({ environment: environmentId, revision }),
      });
    },

    updateLongTermMemory({
      environmentId = getEnvironmentId(),
      id,
      content,
      tags,
      expectedUpdatedAt,
    }) {
      return requestApi(`/runtime/memory/records/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          environment: environmentId,
          content,
          tags,
          expectedUpdatedAt,
        }),
      });
    },

    async deleteLongTermMemory({ environmentId = getEnvironmentId(), id }) {
      const result = await requestApi(
        `/runtime/memory/records/${encodeURIComponent(
          id,
        )}?environment=${environmentQuery(environmentId)}`,
        { method: "DELETE" },
      );
      if (result?.deleted !== true) return result;
      try { await onMemoryDeleted(environmentId, id); }
      catch { /* Receipt storage reports its failure separately; DELETE already succeeded. */ }
      return result;
    },
  });
}

function memoryRecordsPath({ environmentId, limit, offset, query, origin }) {
  const params = new URLSearchParams({
    environment: environmentId,
    limit: String(limit),
    offset: String(offset),
  });
  if (query !== undefined) params.set("q", query);
  if (query === undefined && origin === "passive_observation")
    params.set("origin", origin);
  const route =
    query === undefined
      ? "/runtime/memory/records"
      : "/runtime/memory/records/search";
  return `${route}?${params}`;
}

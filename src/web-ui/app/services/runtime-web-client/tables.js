export function createTableRequests({ requestApi, getEnvironmentId, getConfig }) {
  const supportsTables = () => getConfig()?.backend === "runtime";
  function post(action, body, environment) {
    if (!supportsTables()) throw new Error("Tables require a local Runtime.");
    if (!environment) throw new Error("Select an environment to open Tables.");
    return requestApi(`/runtime/tables/${action}?environment=${encodeURIComponent(environment)}`, {
      method: "POST", cache: "no-store", body: JSON.stringify(body),
    });
  }
  return {
    supportsTables,
    getTableAccess: (environment = getEnvironmentId()) => post("access", {}, environment),
    setTableAccess: (enabled, expectedRevision, environment = getEnvironmentId()) =>
      post("access", { enabled, expectedRevision }, environment),
    queryTables: (query, environment = getEnvironmentId()) => post("query", query, environment),
    changeTables: (change, environment = getEnvironmentId()) => post("change", change, environment),
  };
}

/** Spaces belongs to the local Web UI server and has no Runtime environment parameter. */
export async function requestSpace(action, parameters = {}) {
  const response = await fetch("/spaces/owner", {
    method: "POST", cache: "no-store", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...parameters }),
  });
  const result = await response.json();
  if (response.ok) return result;
  const error = new Error(result.message || result.error || "The Spaces request failed.");
  error.status = response.status;
  throw error;
}

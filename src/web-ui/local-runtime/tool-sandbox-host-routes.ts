import type { IncomingMessage, ServerResponse } from "node:http";
import { readToolSandboxHostPreparation, runToolSandboxHostOperation } from "./tool-sandbox-host-availability.js";
import { readSandboxAutoUpdate, setSandboxAutoUpdate } from "../../runtime/command-sandbox/host/auto-update-preference.js";
import { hasReviewShell } from "./sandbox-review-grants.js";
import { acceptConfigMutationRequest } from "./config-mutation-request.js";
import { isLocalRuntimeManagementRequest } from "./local-management-request-authority.js";
import { readBody, readJsonBody, requestEnvironmentId, sendJson } from "./http.js";

function hasLocalSettingsShell(request: IncomingMessage): boolean {
  const shell = request.headers["x-abot-review-shell"];
  return request.headers["sec-fetch-site"] === "same-origin" && typeof shell === "string" && hasReviewShell(request, shell);
}

async function autoUpdatePreference(request: IncomingMessage, response: ServerResponse) {
  if (!hasLocalSettingsShell(request) || (request.method === "PUT" && !request.headers.origin)) {
    sendJson(response, 403, {ok: false, error: "local_request_required"});
    return;
  }
  if (request.method !== "GET" && request.method !== "PUT") {
    response.setHeader("allow", "GET, PUT");
    sendJson(response, 405, {ok: false, error: "method_not_allowed"});
    return;
  }
  try {
    if (request.method === "PUT") {
      if (!acceptConfigMutationRequest(request, response)) return;
      const body = await readBody(request, {maxBytes: 512}).then(readJsonBody).catch(() => null);
      if (!body || body.confirmed !== true || typeof body.enabled !== "boolean" || Object.keys(body).length !== 2) {
        sendJson(response, 400, {ok: false, error: "auto_update_confirmation_required"});
        return;
      }
      await setSandboxAutoUpdate(body.enabled);
    }
    const preference = await readSandboxAutoUpdate();
    sendJson(response, 200, {ok: true, ...preference});
  } catch (error) {
    const uninstalled = error instanceof Error && error.message === "sandbox_auto_update_unavailable";
    sendJson(response, uninstalled ? 409 : 500, {ok: false, error: uninstalled ? "sandbox_auto_update_unavailable" : "sandbox_preference_unavailable"});
  }
}

export async function handleToolSandboxHost(
  route: string, request: IncomingMessage, response: ServerResponse, url: URL,
  defaultEnvironmentId: string, readEnabled: (environmentId: string) => boolean | null, allowPublishedLoopback = false,
): Promise<boolean> {
  const setup = route === "runtime/tool-sandbox/setup";
  const update = route === "runtime/tool-sandbox/update";
  const mutate = setup || update;
  const preparation = route === "runtime/tool-sandbox/preparation";
  const home = route === "runtime/tool-sandbox/home";
  const preference = route === "runtime/tool-sandbox/auto-update";
  if (!mutate && !preparation && !home && !preference && route !== "runtime/tool-sandbox/status") return false;
  response.setHeader("cache-control", "no-store");
  const localHome = request.headers.origin || request.headers["sec-fetch-site"] === "same-origin";
  if (!isLocalRuntimeManagementRequest(request, allowPublishedLoopback) || (mutate && !request.headers.origin) || (home && !localHome)) {
    sendJson(response, 403, { ok: false, error: "local_request_required" });
    return true;
  }
  if (preference) {
    await autoUpdatePreference(request, response);
    return true;
  }
  if (request.method !== (mutate ? "POST" : "GET")) {
    response.setHeader("allow", mutate ? "POST" : "GET");
    sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }
  if (home) {
    const explicit = url.searchParams.has("environment") || url.searchParams.has("environmentId");
    const enabled = readEnabled(requestEnvironmentId(url, null, explicit ? "" : defaultEnvironmentId));
    const {preparation: snapshot} = await readToolSandboxHostPreparation(Boolean(enabled));
    if (!response.destroyed) sendJson(response, 200, {ok: true, enabled, preparation: snapshot});
    return true;
  }
  if (preparation) {
    const snapshot = await readToolSandboxHostPreparation(true);
    if (!response.destroyed) sendJson(response, 200, {ok: true, ...snapshot});
    return true;
  }
  if (mutate) {
    if (update && !hasLocalSettingsShell(request)) {
      sendJson(response, 403, {ok: false, error: "local_request_required"});
      return true;
    }
    if (!acceptConfigMutationRequest(request, response)) return true;
    try {
      const body = readJsonBody(await readBody(request, { maxBytes: 512 }));
      if (body.confirmed !== true || Object.keys(body).length !== 1) throw new Error("invalid");
    } catch {
      sendJson(response, 400, { ok: false, error: update ? "update_confirmation_required" : "setup_confirmation_required" });
      return true;
    }
  }
  const operation = update ? "update" : setup ? "setup" : "status";
  const result = await runToolSandboxHostOperation(operation);
  if (!response.destroyed) sendJson(response, 200, { ok: true, ...result });
  return true;
}

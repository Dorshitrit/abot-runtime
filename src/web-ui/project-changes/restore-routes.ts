import type { IncomingMessage, ServerResponse } from "node:http";
import { isLocalNativeFileRequest } from "../local-runtime/conversation-file-native-request.js";
import { assertConfigMutationRequest, ConfigMutationRequestError } from "../local-runtime/config-mutation-request.js";
import { readBody, readJsonBody, sendJson } from "../local-runtime/http.js";
import { RequestBodyInputError } from "../local-runtime/request-body-error.js";
import { readProjectChangesIdentifier } from "./access.js";
import { ProjectChangesError } from "./contracts.js";
import type { ProjectRestoreService } from "./restore-service.js";

const chatPrefix = "chat/project-changes/restore-points";
const agentPrefix = "agents/work-folder-restore-points";
type RestoreService = Pick<ProjectRestoreService, "list" | "files" | "preview" | "apply">;

function invalidRestoreReference(): ProjectChangesError {
  return new ProjectChangesError("restore_reference_invalid", "Choose a restore point and files from this conversation.");
}

function restoreIdentifier(value: unknown): string {
  if (typeof value !== "string") throw invalidRestoreReference();
  return readProjectChangesIdentifier(value);
}

function selectedFileIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) throw invalidRestoreReference();
  const ids = value.map(restoreIdentifier);
  if (new Set(ids).size !== ids.length) throw invalidRestoreReference();
  return ids;
}

async function readSelection(request: IncomingMessage, apply: boolean) {
  const allowed = apply ? ["pointId", "fileIds", "revision", "confirmed"] : ["pointId", "fileIds"];
  const body = readJsonBody(await readBody(request, { maxBytes: 16_384 }));
  if (Object.keys(body).some(key => !allowed.includes(key))) throw invalidRestoreReference();
  if (apply && body.confirmed !== true) throw invalidRestoreReference();
  return { pointId: restoreIdentifier(body.pointId), fileIds: selectedFileIds(body.fileIds),
    revision: apply ? restoreIdentifier(body.revision) : "" };
}

function assertRestoreAuthority(request: IncomingMessage, write: boolean): void {
  const site = request.headers["sec-fetch-site"];
  if (!isLocalNativeFileRequest(request) || (site !== undefined && site !== "same-origin"))
    throw new ProjectChangesError("restore_request_rejected", "Open restore points on the computer running ABot.", 403);
  if (request.method === "POST") assertConfigMutationRequest(request);
  if (write && !request.headers.origin)
    throw new ProjectChangesError("restore_request_rejected", "Confirm the restore from this Web UI.", 403);
}

export class ProjectRestoreRoutes {
  constructor(private readonly service: RestoreService) {}

  async handle(route: string, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const prefix = route.startsWith("agents/") ? agentPrefix : chatPrefix;
    if (route !== prefix && !route.startsWith(prefix + "/")) return false;
    const action = route.slice(prefix.length);
    response.setHeader("cache-control", "private, no-store");
    response.setHeader("cross-origin-resource-policy", "same-origin");
    response.setHeader("x-content-type-options", "nosniff");
    try {
      if (!["", "/files", "/preview", "/apply"].includes(action))
        throw new ProjectChangesError("not_found", "Unknown restore action.", 404);
      const method = action === "/preview" || action === "/apply" ? "POST" : "GET";
      if (request.method !== method) throw new ProjectChangesError("method_not_allowed", "Unsupported restore method.", 405);
      assertRestoreAuthority(request, action === "/apply");
      const query = new URL(request.url ?? "/", "http://localhost").searchParams;
      const keys = action === "/files" ? ["environment", "sessionId", "pointId"] : ["environment", "sessionId"];
      if (prefix === agentPrefix) keys.push("agentId");
      if (query.size !== keys.length || keys.some(key => query.getAll(key).length !== 1)) throw invalidRestoreReference();
      const environmentId = restoreIdentifier(query.get("environment"));
      const sessionId = restoreIdentifier(query.get("sessionId"));
      const payload = await this.dispatch(action, environmentId, sessionId, query, request);
      if (!response.destroyed) sendJson(response, 200, { ok: true, ...payload });
    } catch (error) {
      if (!response.destroyed) this.sendFailure(response, error);
    }
    return true;
  }

  private async dispatch(action: string, environment: string, session: string, query: URLSearchParams, request: IncomingMessage) {
    const agent: [string] | [] = query.has("agentId") ? [restoreIdentifier(query.get("agentId"))] : [];
    if (!action) return { points: await this.service.list(environment, session, ...agent) };
    if (action === "/files") return { files: await this.service.files(environment, session, restoreIdentifier(query.get("pointId")), ...agent) };
    const selection = await readSelection(request, action === "/apply");
    if (action === "/preview") return { preview: await this.service.preview(environment, session, selection.pointId, selection.fileIds, ...agent) };
    return { result: await this.service.apply(environment, session, selection.pointId, selection.fileIds, selection.revision, ...agent) };
  }

  private sendFailure(response: ServerResponse, error: unknown): void {
    if (error instanceof ProjectChangesError)
      return sendJson(response, error.statusCode, { ok: false, error: error.code, message: error.message });
    if (error instanceof ConfigMutationRequestError)
      return sendJson(response, error.statusCode, { ok: false, error: "restore_request_rejected", message: "Restore requests require same-origin JSON." });
    if (error instanceof RequestBodyInputError)
      return sendJson(response, 400, { ok: false, error: "invalid_request", message: "Invalid restore request." });
    if (error instanceof Error && error.message === "request_body_too_large")
      return sendJson(response, 413, { ok: false, error: "request_too_large", message: "The restore selection is too large." });
    sendJson(response, 503, { ok: false, error: "restore_unavailable", message: "Restore points are temporarily unavailable." });
  }
}

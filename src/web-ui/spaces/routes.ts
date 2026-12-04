import type { IncomingMessage, ServerResponse } from "node:http";
import { readBody, readJsonBody, sendJson } from "../local-runtime/http.js";
import { withHttpRequestAbortSignal } from "../local-runtime/request-abort.js";
import { RequestBodyInputError } from "../local-runtime/request-body-error.js";
import { isLocalSocketConnectionRequest } from "../local-runtime/socket-connection-authority.js";
import { formatSpaceInvitation, spaceProtocol } from "./invitation.js";
import { SpaceError, SpacesStore } from "./store.js";
import { SpaceMessageWaits } from "./wait.js";

const MAX_SPACE_REQUEST_BYTES = 32 * 1024;
const discussionChanges = new Set(["send", "finish", "start", "spec-set"]);

function requestOrigin(request: IncomingMessage): string {
  const scheme = "encrypted" in request.socket && request.socket.encrypted ? "https" : "http";
  return new URL(`${scheme}://${request.headers.host}`).origin;
}

function requireRoomRequestAuthority(request: IncomingMessage, pathname: string, published: boolean): void {
  if (!isLocalSocketConnectionRequest(request, published))
    throw new SpaceError(403, "Use the Spaces service on the local Web UI.");
  if (request.url !== pathname)
    throw new SpaceError(400, "Spaces routes require a local path without parameters.");
  if (request.headers.origin !== undefined && request.headers.origin !== requestOrigin(request))
    throw new SpaceError(403, "The request origin does not match this Web UI.");
  const site = request.headers["sec-fetch-site"];
  if (site === "same-site" || site === "cross-site")
    throw new SpaceError(403, "Cross-site Spaces requests are not allowed.");
}

function requireRoomOwner(request: IncomingMessage): void {
  const site = request.headers["sec-fetch-site"];
  if (request.headers.authorization !== undefined || request.headers.origin !== requestOrigin(request) ||
      (site !== undefined && site !== "same-origin"))
    throw new SpaceError(403, "Use the same-origin Web UI to manage Spaces.");
}

function participantCredential(request: IncomingMessage): string {
  const bearer = /^Bearer ([a-zA-Z0-9._~-]{1,256})$/i.exec(request.headers.authorization ?? "");
  if (!bearer) throw new SpaceError(401, "A Spaces participant credential is required.");
  return bearer[1];
}

function waitSeconds(value: unknown): number {
  if (value === undefined) return 240;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 300)
    throw new SpaceError(400, "timeoutSeconds must be an integer from 0 to 300.");
  return value;
}

function httpFailure(error: unknown): { status: number; message: string } {
  if (error instanceof SpaceError) return { status: error.status, message: error.message };
  if (error instanceof RequestBodyInputError) return { status: error.statusCode, message: error.message };
  if (error instanceof Error && error.message === "request_body_too_large")
    return { status: 413, message: "The Spaces request exceeds its size limit." };
  return { status: 500, message: "Spaces storage is unavailable." };
}

export class SpacesRoutes {
  private readonly store: SpacesStore;
  private readonly waits = new SpaceMessageWaits();

  constructor(rootDir: string, private readonly published: boolean, private readonly shutdown: AbortSignal) {
    this.store = new SpacesStore(rootDir);
  }

  async handle(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> {
    if (!pathname.startsWith("/spaces/")) return false;
    response.setHeader("cache-control", "no-store");
    response.setHeader("cross-origin-resource-policy", "same-origin");
    response.setHeader("x-content-type-options", "nosniff");
    try {
      requireRoomRequestAuthority(request, pathname, this.published);
      const result = await this.dispatch(request, response, pathname);
      if (!response.destroyed) sendJson(response, 200, result);
    } catch (error) {
      const failure = this.shutdown.aborted ? { status: 503, message: "The local Web UI is stopping." } : httpFailure(error);
      if (!response.destroyed) sendJson(response, failure.status, { ok: false, error: failure.message });
    }
    return true;
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse, pathname: string): Promise<Record<string, unknown>> {
    if (pathname === "/spaces/protocol") {
      if (request.method !== "GET") throw new SpaceError(405, "Fetch the Spaces protocol with GET.");
      return spaceProtocol;
    }
    if (pathname !== "/spaces/owner" && pathname !== "/spaces/agent")
      throw new SpaceError(404, "Unknown Spaces endpoint.");
    if (request.method !== "POST") throw new SpaceError(405, "Send a JSON POST to this Spaces endpoint.");
    const isOwner = pathname === "/spaces/owner";
    if (isOwner) requireRoomOwner(request);
    const credential = isOwner ? undefined : participantCredential(request);
    if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
      throw new SpaceError(415, "Spaces requests require application/json.");
    const input = readJsonBody(await readBody(request, { maxBytes: MAX_SPACE_REQUEST_BYTES }));
    if (!credential) return this.owner(request, input);
    if (input.action === "wait") {
      const seconds = waitSeconds(input.timeoutSeconds);
      const readInput: Record<string, unknown> = { ...input, action: "read" };
      delete readInput.timeoutSeconds;
      return withHttpRequestAbortSignal({ request, response, reason: "Spaces request closed.", run: signal =>
        this.waits.readUntilChange(() => this.store.agent(readInput, credential), seconds, AbortSignal.any([signal, this.shutdown])) });
    }
    const result = await this.store.agent(input, credential);
    if (discussionChanges.has(String(input.action))) this.waits.changed();
    return result;
  }

  private async owner(request: IncomingMessage, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await this.store.owner(input);
    if (discussionChanges.has(String(input.action))) this.waits.changed();
    if ((input.action === "invite" || input.action === "renew-invite") && typeof result.invite === "string" && typeof result.name === "string")
      return { ...result, invitation: formatSpaceInvitation(requestOrigin(request), result.invite, result.name) };
    if (input.action === "state") return this.waits.projectPresence(result);
    return result;
  }
}

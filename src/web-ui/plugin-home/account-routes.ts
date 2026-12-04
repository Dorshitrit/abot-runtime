import type { IncomingMessage, ServerResponse } from "node:http";
import { assertConfigMutationRequest, ConfigMutationRequestError } from "../local-runtime/config-mutation-request.js";
import { isLocalNativeFileRequest } from "../local-runtime/conversation-file-native-request.js";
import { readBody, readJsonBody, sendJson } from "../local-runtime/http.js";
import { RequestBodyInputError } from "../local-runtime/request-body-error.js";
import type { AccountHomeService, BundledAccountId, HomeErrorClass, Projection } from "./bundled-account.js";

export type AccountReadRoute<T extends AccountHomeService> = {
  method: "GET" | "POST";
  query?: "identity";
  maxBodyBytes?: number;
  read(service: T, query: URLSearchParams, body: Projection, signal: AbortSignal): Promise<Projection>;
};
const accountMethods: Readonly<Record<string, string>> = {
  status: "GET", connect: "POST", cancel: "POST", disconnect: "POST",
};
const unavailable = { available: false, connected: false, phase: "idle" };

class AccountRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function invalidInput(): AccountRequestError {
  return new AccountRequestError(400, "invalid_request", "Check the request and try again.");
}

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw invalidInput();
  return value;
}

export function assertFields(input: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(input).some(key => !allowed.includes(key))) throw invalidInput();
}

async function readInput(request: IncomingMessage, action: string, readLimit = 2048): Promise<Record<string, unknown>> {
  // The connect envelope holds the parsed Desktop client file (at most 64 KiB).
  const maxBytes = action === "connect" ? 65_560 : readLimit;
  try {
    return readJsonBody(await readBody(request, { maxBytes }));
  } catch (error) {
    if (error instanceof RequestBodyInputError) throw invalidInput();
    if (error instanceof Error && error.message === "request_body_too_large")
      throw new AccountRequestError(413, "request_too_large", "The request exceeds the size limit.");
    throw error;
  }
}

function assertLocalAuthority(request: IncomingMessage): void {
  const site = request.headers["sec-fetch-site"];
  if (!isLocalNativeFileRequest(request) || (site !== undefined && site !== "same-origin"))
    throw new AccountRequestError(403, "local_only", "Open ABot on the computer running the Runtime to use this account.");
}

function assertQuery(key: string | undefined, query: URLSearchParams): void {
  if (query.size && (query.size !== 1 || !key || !query.has(key))) throw invalidInput();
}

export class AccountHomeRoutes<T extends AccountHomeService> {
  private bundle?: { create(root: string): T; HomeError: HomeErrorClass };
  private instance?: T;
  private stopped = false;
  private readonly prefix: string;

  constructor(
    private readonly id: BundledAccountId,
    private readonly label: string,
    private readonly root: string,
    private readonly getConfigPath: () => string | undefined,
    private readonly permitted: (root: string, configPath?: string) => boolean,
    private readonly load: () => { create(root: string): T; HomeError: HomeErrorClass },
    private readonly reads: Readonly<Record<string, AccountReadRoute<T>>>,
  ) {
    this.prefix = `runtime/${id}/`;
  }

  dispose(): void {
    this.stopped = true;
    this.instance?.dispose();
  }

  private service() {
    this.bundle ??= this.load();
    this.instance ??= this.bundle.create(this.root);
    return this.instance;
  }

  async handle(route: string, request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!route.startsWith(this.prefix)) return false;
    response.setHeader("cache-control", "private, no-store");
    response.setHeader("cross-origin-resource-policy", "same-origin");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once("close", abort);
    try {
      assertLocalAuthority(request);
      const action = route.slice(this.prefix.length);
      const read = Object.hasOwn(this.reads, action) ? this.reads[action] : undefined;
      const method = read?.method ?? (Object.hasOwn(accountMethods, action) ? accountMethods[action] : undefined);
      if (!method) throw new AccountRequestError(404, "unknown_route", `Unknown ${this.label} action.`);
      if (method !== request.method) throw new AccountRequestError(405, "method_not_allowed", "Unsupported request method.");
      if (method !== "GET") assertConfigMutationRequest(request);
      assertQuery(action === "status" ? "attemptId" : read?.query, url.searchParams);
      const body = request.method === "POST" ? await readInput(request, action, read?.maxBodyBytes) : {};
      controller.signal.throwIfAborted();
      if (this.stopped) throw new AccountRequestError(503, "closed", `${this.label} is shutting down.`);
      // Cancel and disconnect must remain available while busy or after the plugin is disabled.
      const needsAccess = action !== "cancel" && action !== "disconnect";
      if (needsAccess && !this.permitted(this.root, this.getConfigPath())) {
        if (action !== "status")
          throw new AccountRequestError(403, "unavailable", `Enable the ${this.label} plugin and its read capabilities to continue.`);
        sendJson(response, 200, { ok: true, ...unavailable });
        return true;
      }
      const result = read ? await read.read(this.service(), url.searchParams, body, controller.signal)
        : await this.dispatch(action, url.searchParams, body, controller.signal);
      if (!response.destroyed) sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      if (!response.destroyed) this.sendFailure(response, error);
    } finally {
      response.removeListener("close", abort);
    }
    return true;
  }

  private async dispatch(action: string, query: URLSearchParams, body: Record<string, unknown>, signal: AbortSignal) {
    const service = this.service();
    switch (action) {
      case "status": {
        const result = query.has("attemptId") ? await service.attempt(identifier(query.get("attemptId"))) : await service.status();
        return { ...result, available: true };
      }
      case "connect": {
        assertFields(body, ["client"]);
        if (!body.client || typeof body.client !== "object" || Array.isArray(body.client)) throw invalidInput();
        const result = await service.connect(body.client);
        // The URL belongs to the requesting tab. Release its pending callback if that tab left before delivery.
        if (signal.aborted) await service.cancel(result.attemptId);
        return result;
      }
      case "cancel":
        assertFields(body, ["attemptId"]);
        await service.cancel(identifier(body.attemptId));
        return {};
      case "disconnect":
        assertFields(body, ["identity"]);
        await service.disconnect(body.identity === undefined ? undefined : identifier(body.identity));
        return {};
      default: throw invalidInput();
    }
  }

  private sendFailure(response: ServerResponse, error: unknown): void {
    if (error instanceof AccountRequestError) {
      const code = error.code === "method_not_allowed" ? error.code : this.id + "_" + error.code;
      return sendJson(response, error.status, { ok: false, error: code, message: error.message });
    }
    if (error instanceof ConfigMutationRequestError)
      return sendJson(response, error.statusCode, { ok: false, error: this.id + "_request_rejected", message: error.message });
    if (this.bundle && error instanceof this.bundle.HomeError)
      return sendJson(response, error.httpStatus, { ok: false, error: this.id + "_action_failed", message: error.message });
    sendJson(response, 500, { ok: false, error: this.id + "_unavailable", message: `${this.label} is temporarily unavailable.` });
  }
}

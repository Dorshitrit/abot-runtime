import type { EmbeddingProfileUsage } from "./embedding-profile-usage.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { LongTermMemoryOnboardingService } from "../../runtime/long-term-memory/onboarding/contracts.js";
import { acceptConfigMutationRequest } from "./config-mutation-request.js";
import { getString, sendJson } from "./http.js";
import { withHttpRequestAbortSignal } from "./request-abort.js";

type JsonBody = Record<string, unknown> | null;

export class LongTermMemoryOnboardingRoutes {
  constructor(
    private readonly service:
      | LongTermMemoryOnboardingService
      | (() => LongTermMemoryOnboardingService),
    private readonly usage?: EmbeddingProfileUsage,
  ) {}

  private currentService(): LongTermMemoryOnboardingService {
    return typeof this.service === "function" ? this.service() : this.service;
  }

  async handle(params: {
    method: string;
    route: string;
    environmentId?: string;
    url: URL;
    body: JsonBody;
    request: IncomingMessage;
    response: ServerResponse;
  }): Promise<boolean> {
    try {
      return await this.handleKnownRoute(params);
    } catch (error) {
      sendJson(params.response, readErrorStatus(error), {
        ok: false,
        error: "long_term_memory_onboarding_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }

  private async handleKnownRoute(params: {
    method: string;
    route: string;
    environmentId?: string;
    url: URL;
    body: JsonBody;
    request: IncomingMessage;
    response: ServerResponse;
  }): Promise<boolean> {
    if (params.method === "GET" && params.route === "runtime/memory") {
      const includeUsage = params.url.searchParams.get("usage") === "1";
      const usage = includeUsage ? await this.usage?.read(params.environmentId ?? "") : undefined;
      sendJson(params.response, 200, {
        ok: true,
        ...(usage ? { usage } : {}),
        status: await this.currentService().status(),
      });
      return true;
    }
    if (params.method === "GET" && params.route === "runtime/memory/models") {
      const providerId = params.url.searchParams.get("provider") ?? "";
      sendJson(params.response, 200, {
        ok: true,
        catalog: await withHttpRequestAbortSignal({
          request: params.request,
          response: params.response,
          reason: "memory_onboarding_discovery_request_aborted",
          run: (abortSignal) =>
            this.currentService().discover({ providerId, abortSignal }),
        }),
      });
      return true;
    }
    if (params.method === "POST" && params.route === "runtime/memory/enable") {
      if (!acceptConfigMutationRequest(params.request, params.response))
        return true;
      const result = await withHttpRequestAbortSignal({
        request: params.request,
        response: params.response,
        reason: "memory_onboarding_enable_request_aborted",
        run: (abortSignal) =>
          this.currentService().enable({
            providerId: getString(params.body?.providerId),
            model: getString(params.body?.model),
            ...(getString(params.body?.profileId)
              ? { profileId: getString(params.body?.profileId) }
              : {}),
            emitClientEvents: params.body?.emitClientEvents === true,
            abortSignal,
          }),
      });
      sendJson(params.response, 200, { ok: true, ...result });
      return true;
    }
    if (params.method === "POST" && params.route === "runtime/memory/profiles") {
      if (!acceptConfigMutationRequest(params.request, params.response)) return true;
      const result = await withHttpRequestAbortSignal({
        request: params.request,
        response: params.response,
        reason: "memory_profile_save_request_aborted",
        run: (abortSignal) => this.currentService().saveProfile({
          providerId: getString(params.body?.providerId),
          model: getString(params.body?.model),
          label: getString(params.body?.label),
          abortSignal,
        }),
      });
      sendJson(params.response, 200, { ok: true, ...result });
      return true;
    }
    if (params.method === "DELETE" && params.route === "runtime/memory/profiles") {
      if (!acceptConfigMutationRequest(params.request, params.response)) return true;
      const result = await withHttpRequestAbortSignal({
        request: params.request,
        response: params.response,
        reason: "memory_profile_remove_request_aborted",
        run: (abortSignal) => {
          const profileId = getString(params.body?.profileId);
          if (this.usage) return this.usage.removeProfile(profileId, abortSignal);
          return this.currentService().removeProfile({ profileId, abortSignal });
        },
      });
      sendJson(params.response, 200, { ok: true, ...result });
      return true;
    }
    if (params.method === "POST" && params.route === "runtime/memory/disable") {
      if (!acceptConfigMutationRequest(params.request, params.response))
        return true;
      sendJson(params.response, 200, {
        ok: true,
        ...(await this.currentService().disable()),
      });
      return true;
    }
    return false;
  }
}

function readErrorStatus(error: unknown): number {
  if (!error || typeof error !== "object" || !("statusCode" in error)) {
    return 400;
  }
  const statusCode = Number(error.statusCode);
  return Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
    ? statusCode
    : 400;
}

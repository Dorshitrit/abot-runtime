import { createManagedLlamaHandoff, type ConfigurationHandoff } from "../managed-llama/configuration-handoff.js";
import { withHttpRequestAbortSignal } from "./request-abort.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assertConfigMutationRequest,
  ConfigMutationRequestError,
} from "./config-mutation-request.js";
import { readBody, readJsonBody, sendJson } from "./http.js";
import { RuntimeSetupError, type RuntimeSetupActivation } from "./runtime-setup-input.js";
import { applyAndCompleteRuntimeSetup } from "./runtime-setup-completion.js";
import { runtimeSetupContextWindowErrorDetails } from "./runtime-setup-context-window.js";
import { RuntimeSetupService } from "./runtime-setup-service.js";

export class RuntimeSetupRoutes {
  private pendingApplies = 0;

  constructor(
    private readonly service: RuntimeSetupService,
    private readonly resolveSaveInput: ConfigurationHandoff = createManagedLlamaHandoff("runtime"),
  ) {}

  get isApplying(): boolean {
    return this.pendingApplies > 0;
  }

  /** Keep wizard changes closed until every concurrent Apply has settled its receipt. */
  async applyAndComplete(apply: () => Promise<RuntimeSetupActivation>): Promise<RuntimeSetupActivation> {
    this.pendingApplies++;
    try {
      return await applyAndCompleteRuntimeSetup(this, apply);
    } finally {
      this.pendingApplies--;
    }
  }

  status() {
    return this.service.status();
  }

  finalize(connectionRevision?: string): Promise<boolean> {
    return this.service.finalize(connectionRevision);
  }

  async handle(params: {
    method: string;
    route: string;
    request: IncomingMessage;
    response: ServerResponse;
  }): Promise<boolean> {
    if (!["runtime/setup", "runtime/setup/connection"].includes(params.route)) return false;
    params.response.setHeader("cache-control", "no-store");
    try {
      if (params.method === "GET" && params.route === "runtime/setup") {
        sendJson(params.response, 200, {
          ok: true,
          setup: await this.service.status(),
        });
        return true;
      }
      if (params.method !== "POST") {
        sendJson(params.response, 405, {
          ok: false,
          error: "method_not_allowed",
        });
        return true;
      }
      assertConfigMutationRequest(params.request);
      const body = readJsonBody(
        await readBody(params.request, { maxBytes: 16_384 }),
      );
      if (params.route === "runtime/setup/connection") {
        const connection = await withHttpRequestAbortSignal({
          request: params.request, response: params.response, reason: "model_connection_inspection_aborted",
          run: (signal) => this.service.inspectConnection(body, signal),
        });
        sendJson(params.response, 200, { ok: true, connection });
        return true;
      }
      sendJson(params.response, 200, {
        ok: true,
        ...(await this.service.save(this.resolveSaveInput(body))),
      });
    } catch (error) {
      const isPublicError =
        error instanceof RuntimeSetupError ||
        error instanceof ConfigMutationRequestError;
      sendJson(params.response, isPublicError ? error.statusCode : 400, {
        ok: false,
        ...runtimeSetupContextWindowErrorDetails(error),
        error:
          error instanceof RuntimeSetupError
            ? error.code
            : "runtime_setup_failed",
        message: isPublicError
          ? error.message
          : "Setup could not be saved. Check the existing configuration and file access, then try again.",
      });
    }
    return true;
  }
}

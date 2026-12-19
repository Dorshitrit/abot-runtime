import type { IncomingMessage, ServerResponse } from "node:http";
import { PluginInstallError } from "../../plugin-contract/install-source.js";
import { ConfigFileConflictError } from "../../runtime/adapters/config-file-transaction.js";
import { PluginConfigurationError } from "../../runtime/plugins/configuration-store.js";
import { PluginUpdateChecker } from "../../runtime/plugins/installation/marketplace-updates.js";
import { PluginManagementError } from "../plugin-management-service.js";
import {
  applyPluginUpdate,
  reviewPluginUpdate,
  type ApplyPluginUpdate,
} from "../plugin-update-service.js";
import { acceptConfigMutationRequest } from "./config-mutation-request.js";
import { sendJson } from "./http.js";

function sendUpdateError(response: ServerResponse, error: unknown) {
  if (
    error instanceof PluginInstallError ||
    error instanceof PluginManagementError ||
    error instanceof PluginConfigurationError
  )
    return sendJson(response, error.statusCode, {
      ok: false,
      error: error.code,
      message: error.message,
    });
  if (error instanceof ConfigFileConflictError)
    return sendJson(response, 409, {
      ok: false,
      error: "config_changed",
      message: "Configuration changed. Review the update again.",
    });
  // A load error may include plugin-generated text or private configuration.
  sendJson(response, 500, {
    ok: false,
    error: "plugin_update_failed",
    message:
      "Plugin update failed. Refresh Installed and check Runtime status.",
  });
}

const check = "runtime/plugins/updates/check";
const review = "runtime/plugins/updates/review";
const apply = "runtime/plugins/updates/apply";

export class PluginUpdateRoutes {
  constructor(
    private readonly options: {
      rootDir: string;
      requireMutationIdle?: () => void;
      getConfigPath?: () => string | undefined;
      applyPluginUpdate?: ApplyPluginUpdate;
    },
    private readonly checker = new PluginUpdateChecker(),
  ) {}

  async handle(params: {
    method: string;
    route: string;
    body: Record<string, unknown> | null;
    request?: IncomingMessage;
    response: ServerResponse;
  }): Promise<boolean> {
    const { method, route, body, request, response } = params;
    if (![check, review, apply].includes(route)) return false;
    if (method !== "POST") {
      sendJson(response, 405, { ok: false, error: "method_not_allowed" });
      return true;
    }
    if (!request) {
      sendJson(response, 403, { ok: false, error: "request_origin_required" });
      return true;
    }
    if (!acceptConfigMutationRequest(request, response)) return true;
    try {
      const result = await this.dispatch(route, body);
      sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      sendUpdateError(response, error);
    }
    return true;
  }

  private async dispatch(route: string, body: Record<string, unknown> | null) {
    if (route === check)
      return this.checker.check(this.options.rootDir, body?.manual === true);
    const options = {
      rootDir: this.options.rootDir,
      configPath: this.options.getConfigPath?.(),
      requireMutationIdle: this.options.requireMutationIdle,
      applyConfiguration: this.options.applyPluginUpdate,
    };
    if (route === review)
      return { review: await reviewPluginUpdate(options, body) };
    return applyPluginUpdate(options, body);
  }
}

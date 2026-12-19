import { PluginUpdateRoutes } from "./plugin-update-routes.js";
import type { ApplyPluginUpdate } from "../plugin-update-service.js";
import { PluginConfigurationRoutes } from "./plugin-configuration-routes.js";
import { PluginRemovalRoutes } from "./plugin-removal-routes.js";
import type { PluginRemovalRuntime } from "../plugin-removal-service.js";
import { PluginInstallationRoutes } from "./plugin-installation-routes.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  getRuntimePluginSnapshot,
  PluginManagementError,
  setRuntimePluginEnabled,
  setSetupPluginEnabled,
} from "../plugin-management-service.js";
import { sendJson } from "./http.js";
import { isSetupConnectionRevision, RuntimeSetupError } from "./runtime-setup-input.js";

export class PluginManagementRoutes {
  private readonly configuration: PluginConfigurationRoutes;
  private readonly removal: PluginRemovalRoutes;
  private readonly updates: PluginUpdateRoutes;
  private readonly installation: PluginInstallationRoutes;
  constructor(
    private readonly options: {
      rootDir: string;
      requireMutationIdle?: () => void;
      requireSetupSelectionIdle?: () => void;
      removalRuntime?: PluginRemovalRuntime;
      applyPluginUpdate?: ApplyPluginUpdate;
      getConfigPath?: () => string | undefined;
    },
  ) {
    this.configuration = new PluginConfigurationRoutes(options);
    this.removal = new PluginRemovalRoutes(options);
    this.updates = new PluginUpdateRoutes(options);
    this.installation = new PluginInstallationRoutes(options);
  }

  async handle(params: {
    method: string;
    route: string;
    body: Record<string, unknown> | null;
    request?: IncomingMessage;
    response: ServerResponse;
  }): Promise<boolean> {
    if (await this.configuration.handle(params)) return true;
    if (await this.installation.handle(params)) return true;
    if (await this.updates.handle(params)) return true;
    if (await this.removal.handle(params)) return true;
    if (params.route !== "runtime/plugins") return false;
    const options = {
      rootDir: this.options.rootDir,
      configPath: this.options.getConfigPath?.(),
      requireMutationIdle: this.options.requireMutationIdle,
    };
    try {
      if (params.method === "GET") {
        sendJson(params.response, 200, {
          ok: true,
          ...getRuntimePluginSnapshot(options),
        });
        return true;
      }
      if (params.method === "PUT") {
        const revision = params.request?.headers["x-abot-setup-revision"];
        let result;
        if (revision === undefined) {
          this.options.requireMutationIdle?.();
          result = await setRuntimePluginEnabled(options, params.body);
        } else {
          if (!isSetupConnectionRevision(revision))
            throw new RuntimeSetupError("invalid_setup_revision", "Refresh setup before changing plugins.");
          const requireMutationIdle = this.options.requireSetupSelectionIdle ?? this.options.requireMutationIdle;
          requireMutationIdle?.();
          result = await setSetupPluginEnabled({ ...options, requireMutationIdle }, params.body, revision);
        }
        sendJson(params.response, 200, { ok: true, ...result });
        return true;
      }
      sendJson(params.response, 405, {
        ok: false,
        error: "method_not_allowed",
      });
    } catch (error) {
      if (error instanceof PluginManagementError || error instanceof RuntimeSetupError) {
        sendJson(params.response, error.statusCode, {
          ok: false,
          error: error.code,
          message: error.message,
        });
        return true;
      }
      sendJson(params.response, 500, {
        ok: false,
        error: "plugin_management_failed",
        message: "Plugin configuration could not be loaded or saved.",
      });
    }
    return true;
  }
}

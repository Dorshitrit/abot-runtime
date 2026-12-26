import { ChatGptWebIntegration } from "./chatgpt-auth/web-integration.js";
import type {
  AppliedGatewayConfigurations,
  RuntimeSetupGatewayRestorePoint,
} from "./runtime-setup-gateway.js";
import { RuntimeSetupGateway } from "./runtime-setup-gateway.js";
import type { RuntimeSetupActivation } from "./local-runtime/runtime-setup-input.js";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isLocalNativeFileRequest } from "./local-runtime/conversation-file-native-request.js";
import { conversationRevealLabel } from "./local-runtime/conversation-file-reveal.js";
import { issueReviewShell } from "./local-runtime/sandbox-review-grants.js";
import { servePluginHomeAsset } from "./plugin-home-assets.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";

import {
  resolveWebUiEnvironmentConfig,
  type WebUiEnvironmentOption,
} from "./environment-config.js";
export {
  resolveWebUiEnvironmentConfig,
  type WebUiEnvironmentOption,
} from "./environment-config.js";
import { closeRuntimeSetupServices } from "./runtime-setup-shutdown.js";
import type { ModelProviderAdapterRegistry } from "../model-gateway/index.js";
import { loadDotEnvFile } from "../shared/load-dotenv.js";
import { waitForWebUiListening } from "./server-readiness.js";
import {
  recoverRuntimeSetupEdit,
  requireRuntimeSetupEditSettled,
} from "./local-runtime/runtime-setup-edit-recovery.js";
import { createWebUiShutdown } from "./server-shutdown.js";
import { ExternalBridgeWebBackend } from "./external-bridge-backend.js";
import { WebClientStateRoutes } from "./client-state/routes.js";
import { SpacesRoutes } from "./spaces/routes.js";
import { LocalRuntimeWebBackend, type LocalRuntimeBackendOptions } from "./local-runtime-backend.js";
import { resolveWebUiAddress } from "./web-ui-address.js";
import { createLinkPreviewRouteHandler } from "./link-preview/routes.js";
import { WebSystemHostService } from "./system-host-service.js";
import { allowsPublishedLoopbackAuthority } from "./forwarded-loopback-policy.js";
import { cancelScheduledSandboxAutoUpdate, scheduleSandboxAutoUpdate } from "../runtime/command-sandbox/host/automatic-maintenance-scheduler.js";
import {
  acceptWebUiHttpAuthority,
  acceptWebUiUpgradeAuthority,
} from "./request-authority.js";

const DEFAULT_WEB_BACKEND = "runtime";
const DEFAULT_BRIDGE_API_BASE = "http://127.0.0.1:8787/abot/api";
const DEFAULT_BRIDGE_REALTIME_URL = "ws://127.0.0.1:8787/abot/realtime";
const DEFAULT_BRIDGE_HEALTH_URL = "http://127.0.0.1:8787/abot/health";
const DEFAULT_BRIDGE_AGENT_MODE_URL = "http://127.0.0.1:8787/abot/agent-mode";
const DEFAULT_ASSISTANT_HOST_URL = "http://127.0.0.1:5188";
const DEFAULT_SETUP_COMMAND_MODE = "source";

export type WebUiSetupCommandMode = "source" | "package";

type WebUiServerOptions = {
  host?: string;
  port?: number;
  backend?: "runtime" | "bridge";
  apiBaseUrl?: string;
  realtimeUrl?: string;
  healthUrl?: string;
  agentModeUrl?: string;
  assistantHostUrl?: string;
  apiToken?: string;
  defaultEnvironmentId?: string;
  environments?: WebUiEnvironmentOption[];
  appDir?: string;
  rootDir?: string;
  configPath?: string;
  setupCommandMode?: WebUiSetupCommandMode;
  sandboxMaintenanceOnStart?: boolean;
  runtimeBridge?: LocalRuntimeBackendOptions["runtimeBridge"];
  providerAdapters?: ModelProviderAdapterRegistry;
  onRuntimeSetup?: (configPath: string) => Promise<RuntimeSetupActivation>;
  createRuntimeSetupRestorePoint?: () => RuntimeSetupGatewayRestorePoint;
  checkRuntimeSetupActivation?: (
    configPath: string,
  ) => Promise<RuntimeSetupActivation>;
};

type WebUiServerHandle = {
  ready: () => Promise<string>;
  close: () => Promise<void>;
};

type ResolvedWebUiServerOptions = Required<
  Omit<
    WebUiServerOptions,
    | "appDir"
    | "rootDir"
    | "configPath"
    | "providerAdapters"
    | "runtimeBridge"
    | "sandboxMaintenanceOnStart"
    | "onRuntimeSetup"
    | "createRuntimeSetupRestorePoint"
    | "checkRuntimeSetupActivation"
  >
> & {
  appDir: string;
  rootDir?: string;
  configPath?: string;
  providerAdapters?: ModelProviderAdapterRegistry;
};

function resolveWebApiToken(): string {
  return (
    process.env.LLM_RUNTIME_WEB_API_TOKEN ||
    process.env.CHAT_API_AUTH_TOKEN ||
    process.env.CHAT_HISTORY_API_TOKEN ||
    ""
  );
}

function getOptionsFromEnv(): {
  host: string;
  port: number;
  backend: "runtime" | "bridge";
  apiBaseUrl: string;
  realtimeUrl: string;
  healthUrl: string;
  agentModeUrl: string;
  assistantHostUrl: string;
  apiToken: string;
  defaultEnvironmentId?: string;
  rootDir: string;
  configPath?: string;
  setupCommandMode: WebUiSetupCommandMode;
} {
  loadDotEnvFile();
  const address = resolveWebUiAddress(process.env);
  const backend =
    process.env.LLM_RUNTIME_WEB_BACKEND === "bridge"
      ? "bridge"
      : DEFAULT_WEB_BACKEND;
  const rootDir = process.cwd();
  const configPath = process.env.LLM_RUNTIME_CONFIG_FILE;
  return {
    host: address.listenHost,
    port: address.port,
    backend,
    apiBaseUrl:
      process.env.LLM_RUNTIME_WEB_API_BASE_URL || DEFAULT_BRIDGE_API_BASE,
    realtimeUrl:
      process.env.LLM_RUNTIME_WEB_REALTIME_URL || DEFAULT_BRIDGE_REALTIME_URL,
    healthUrl:
      process.env.LLM_RUNTIME_WEB_HEALTH_URL || DEFAULT_BRIDGE_HEALTH_URL,
    agentModeUrl:
      process.env.LLM_RUNTIME_WEB_AGENT_MODE_URL ||
      DEFAULT_BRIDGE_AGENT_MODE_URL,
    assistantHostUrl:
      process.env.LLM_RUNTIME_WEB_ASSISTANT_HOST_URL ||
      DEFAULT_ASSISTANT_HOST_URL,
    apiToken: resolveWebApiToken(),
    defaultEnvironmentId: process.env.LLM_RUNTIME_WEB_ENVIRONMENT,
    rootDir,
    configPath,
    setupCommandMode: DEFAULT_SETUP_COMMAND_MODE,
  };
}

function resolveAppDir(explicit?: string): string {
  if (explicit) return resolve(explicit);
  return resolve(process.cwd(), "src/web-ui/app");
}

function contentTypeFor(pathname: string): string {
  if (pathname.endsWith(".html")) return "text/html; charset=utf-8";
  if (pathname.endsWith(".css")) return "text/css; charset=utf-8";
  if (pathname.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (pathname.endsWith(".json")) return "application/json; charset=utf-8";
  if (pathname.endsWith(".svg")) return "image/svg+xml";
  if (pathname.endsWith(".jpg")) return "image/jpeg";
  if (pathname.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: Record<string, unknown>,
): void {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload));
}

async function serveStaticFile(
  requestedPath: string,
  res: ServerResponse,
  appDir: string,
  shell: () => string | undefined,
  localDesktop: boolean,
): Promise<boolean> {
  const relative = normalize(decodeURIComponent(requestedPath)).replace(
    /^[/\\]+/,
    "",
  );
  const filePath = resolve(appDir, relative);
  if (!filePath.startsWith(appDir)) {
    sendJson(res, 403, { ok: false, error: "invalid_static_path" });
    return true;
  }

  try {
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) throw new Error("not a file");
    if (requestedPath === "/index.html") {
      const token = shell();
      if (token) {
        const html = await readFile(filePath, "utf8");
        res.writeHead(200, {"content-type": "text/html; charset=utf-8", "cache-control": "private, no-store",
          "content-security-policy": "frame-ancestors 'none'"});
        const label = localDesktop && conversationRevealLabel();
        const reveal = label ? '<meta name="abot-file-reveal" content="' + label + '">' : "";
        res.end(html.replace("<head>", '<head><meta name="abot-review-shell" content="' + token + '">' + reveal));
        return true;
      }
    }
    res.writeHead(200, {
      "content-type": contentTypeFor(filePath),
      "cache-control": "no-store",
    });
    createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  appDir: string,
  publishedReviewShell?: boolean,
): Promise<void> {
  const shell = () => publishedReviewShell === undefined ? undefined : issueReviewShell(req, publishedReviewShell);
  const incomingUrl = new URL(req.url || "/", "http://localhost");
  const requestedPath =
    incomingUrl.pathname === "/" ? "/index.html" : incomingUrl.pathname;
  if (await servePluginHomeAsset(req, res, requestedPath)) return;
  const localDesktop = isLocalNativeFileRequest(req);
  if (await serveStaticFile(requestedPath, res, appDir, shell, localDesktop)) {
    return;
  }
  if (!incomingUrl.pathname.includes(".")) {
    if (await serveStaticFile("/index.html", res, appDir, shell, localDesktop)) {
      return;
    }
  }
  sendJson(res, 404, { ok: false, error: "not_found" });
}

export function startWebUiServer(
  overrides: WebUiServerOptions = {},
): WebUiServerHandle {
  const startupRoots = new Set([
    process.cwd(),
    overrides.rootDir ?? process.cwd(),
  ]);
  for (const rootDir of startupRoots) requireRuntimeSetupEditSettled(rootDir);
  const envOptions = getOptionsFromEnv();
  const rootDir = overrides.rootDir ?? envOptions.rootDir;
  const configPath = overrides.configPath ?? envOptions.configPath;
  const environmentConfig = resolveWebUiEnvironmentConfig({
    rootDir,
    configPath,
    defaultEnvironmentId:
      overrides.defaultEnvironmentId ?? envOptions.defaultEnvironmentId,
  });
  const options: ResolvedWebUiServerOptions = {
    ...envOptions,
    ...environmentConfig,
    ...overrides,
    appDir: resolveAppDir(overrides.appDir),
    rootDir,
    configPath,
    defaultEnvironmentId:
      overrides.defaultEnvironmentId ?? environmentConfig.defaultEnvironmentId,
    environments: overrides.environments ?? environmentConfig.environments,
  };
  const setupGateway = new RuntimeSetupGateway({
    rootDir,
    providerAdapters: options.providerAdapters,
  });
  const activateSetup =
    overrides.onRuntimeSetup ??
    ((path: string, applied?: AppliedGatewayConfigurations) =>
      setupGateway.activate(path, applied));
  const wss = new WebSocketServer({ noServer: true });
  const allowPublishedLoopback = allowsPublishedLoopbackAuthority(options.host);
  const chatGptWeb = options.backend === "runtime" ? new ChatGptWebIntegration({ allowPublishedLoopback }) : null;
  const localRuntimeBackend =
    options.backend === "runtime"
      ? new LocalRuntimeWebBackend({
          chatGptAuthRoutes: chatGptWeb?.routes,
          allowPublishedLoopback,
          runtimeBridge: overrides.runtimeBridge,
          rootDir: options.rootDir,
          configPath: options.configPath,
          defaultEnvironmentId: options.defaultEnvironmentId,
          resolveEnvironmentConfig: (activeConfigPath) => {
            const current = resolveWebUiEnvironmentConfig({
              rootDir,
              configPath: activeConfigPath ?? configPath,
              defaultEnvironmentId:
                overrides.defaultEnvironmentId ??
                envOptions.defaultEnvironmentId,
            });
            return {
              ...current,
              environments: overrides.environments ?? current.environments,
            };
          },
          onRuntimeSetup: activateSetup,
          captureRuntimeSetupConfiguration: overrides.onRuntimeSetup
            ? undefined
            : (path) => setupGateway.captureConfiguration(path),
          createRuntimeSetupRestorePoint:
            overrides.createRuntimeSetupRestorePoint ??
            (overrides.onRuntimeSetup
              ? undefined
              : () => setupGateway.createRestorePoint()),
          checkRuntimeSetupActivation:
            overrides.checkRuntimeSetupActivation ??
            (overrides.onRuntimeSetup
              ? undefined
              : (path, applied) => setupGateway.checkActivation(path, applied)),
          ...(options.providerAdapters
            ? { providerAdapters: options.providerAdapters }
            : {}),
        })
      : null;
  const externalBridgeBackend =
    options.backend === "bridge"
      ? new ExternalBridgeWebBackend({
          apiBaseUrl: options.apiBaseUrl,
          realtimeUrl: options.realtimeUrl,
          healthUrl: options.healthUrl,
          agentModeUrl: options.agentModeUrl,
          assistantHostUrl: options.assistantHostUrl,
          apiToken: options.apiToken,
        })
      : null;
  if (localRuntimeBackend) {
    wss.on("connection", (client) => {
      localRuntimeBackend.handleRealtimeConnection(client);
    });
  } else if (externalBridgeBackend) {
    wss.on("connection", (client) => {
      externalBridgeBackend.handleRealtimeConnection(client);
    });
  }

  const listenAbort = new AbortController();
  const spaces = new SpacesRoutes(rootDir, allowPublishedLoopback, listenAbort.signal);
  const handleLinkPreview = createLinkPreviewRouteHandler();
  const clientState = new WebClientStateRoutes(rootDir, () => {
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(JSON.stringify({ type: "workspace_changed", resources: ["client-state"] }));
    }
  }, localRuntimeBackend ? (input) => localRuntimeBackend.validateQueueTarget(input) : undefined);
  const systemHost = localRuntimeBackend
    ? new WebSystemHostService(
        rootDir,
        () => localRuntimeBackend.notifyHostConnectionChanged(),
        (environmentId) => localRuntimeBackend.nativePermissions(environmentId),
      )
    : null;
  const server = createServer((req, res) => {
    void (async () => {
      if (
        !acceptWebUiHttpAuthority(
          req,
          res,
          options.host,
          allowPublishedLoopback,
        )
      )
        return;
      if (await handleLinkPreview(req, res)) return;
      const pathname = new URL(req.url || "/", "http://localhost").pathname;
      if (await spaces.handle(req, res, pathname)) return;
      if (await chatGptWeb?.handle(req, res, pathname)) return;
      if (await clientState.handle(req, res, pathname)) return;
      if (await systemHost?.handleHttp(req, res, pathname)) return;
      if (pathname === "/web-config") {
        const currentEnvironments =
          localRuntimeBackend?.environmentConfig() ?? options;
        sendJson(res, 200, {
          ok: true,
          apiBasePath: "/web-api",
          healthPath: "/web-health",
          agentModePath: "/web-agent-mode",
          assistantHostPath: "/assistant-host",
          realtimePath: "/web-realtime",
          defaultEnvironmentId: currentEnvironments.defaultEnvironmentId,
          environments: currentEnvironments.environments,
          authConfigured: Boolean(options.apiToken),
          supportsProjects: Boolean(localRuntimeBackend),
          supportedToolPermissionModes: localRuntimeBackend
            ? ["ask", "full_access", "full_plus"]
            : ["ask", "full_access"],
          backend: options.backend,
          setupCommandMode: options.setupCommandMode,
        });
        return;
      }
      if (pathname === "/web-health" || pathname === "/web-api/health") {
        if (localRuntimeBackend) {
          await localRuntimeBackend.handleHttp(req, res, pathname);
          return;
        }
        await externalBridgeBackend?.handleHttp(req, res, pathname);
        return;
      }
      if (
        pathname === "/web-agent-mode" ||
        pathname === "/web-api/agent-mode"
      ) {
        if (localRuntimeBackend) {
          await localRuntimeBackend.handleHttp(req, res, pathname);
          return;
        }
        await externalBridgeBackend?.handleHttp(req, res, pathname);
        return;
      }
      if (pathname.startsWith("/web-api/") || pathname === "/web-api") {
        if (localRuntimeBackend) {
          await localRuntimeBackend.handleHttp(req, res, pathname);
          return;
        }
        await externalBridgeBackend?.handleHttp(req, res, pathname);
        return;
      }
      if (
        pathname.startsWith("/assistant-host/") ||
        pathname === "/assistant-host"
      ) {
        if (localRuntimeBackend) {
          if (await localRuntimeBackend.handleHttp(req, res, pathname)) {
            return;
          }
        }
        if (await externalBridgeBackend?.handleHttp(req, res, pathname)) {
          return;
        }
        return;
      }
      await serveStatic(req, res, options.appDir, localRuntimeBackend ? allowPublishedLoopback : undefined);
    })().catch((error) => {
      sendJson(res, 500, {
        ok: false,
        error: "web_ui_server_error",
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (systemHost?.handleUpgrade(req, socket, head, options.host)) return;
    if (
      !acceptWebUiUpgradeAuthority(
        req,
        socket,
        options.host,
        allowPublishedLoopback,
      )
    )
      return;
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (pathname !== "/web-realtime") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  if (localRuntimeBackend && overrides.sandboxMaintenanceOnStart) {
    server.once("listening", scheduleSandboxAutoUpdate);
    listenAbort.signal.addEventListener("abort", cancelScheduledSandboxAutoUpdate, {once: true});
  }
  let schedulerStartup: Promise<void> | undefined;
  server.listen(
    {
      port: options.port,
      host: options.host,
      signal: listenAbort.signal,
    },
    () => {
      if (listenAbort.signal.aborted) return;
      // Only the process that owns the listener may start local background work.
      schedulerStartup = localRuntimeBackend?.start(
        options.environments.map(({ id }) => id),
      );
      console.log(
        `abot web UI listening on http://${options.host}:${options.port}`,
      );
      if (localRuntimeBackend) {
        console.log("using local abot backend");
      } else if (externalBridgeBackend) {
        console.log(`using external bridge HTTP ${options.apiBaseUrl}`);
        console.log(`using external bridge realtime ${options.realtimeUrl}`);
      }
    },
  );

  return {
    ready: () => waitForWebUiListening(server, listenAbort.signal),
    close: createWebUiShutdown(
      server,
      wss,
      () => schedulerStartup,
      () =>
        closeRuntimeSetupServices(
          async () => { chatGptWeb?.close(); await localRuntimeBackend?.stop(); },
          () => setupGateway.close(),
          async () => systemHost?.close(),
        ),
      listenAbort,
    ),
  };
}

export async function startWebUiServerWithRecovery(
  overrides: WebUiServerOptions = {},
): Promise<WebUiServerHandle> {
  await recoverRuntimeSetupEdit(overrides.rootDir ?? process.cwd());
  return startWebUiServer(overrides);
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
  await startWebUiServerWithRecovery({sandboxMaintenanceOnStart: true});
}

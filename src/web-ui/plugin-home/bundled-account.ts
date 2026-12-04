import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import { inspectRuntimeConfigFileWithMeta } from "../../runtime/config/loader.js";
import { resolveBundledRuntimeRoot } from "../../runtime/plugins/bundled-root.js";
import { resolveContainedPluginFile } from "../../runtime/plugins/manifest-discovery.js";
import { parseAgentPluginManifest } from "../../runtime/plugins/manifest-validator.js";
import { resolvePluginPlatformCompatibility } from "../../runtime/plugins/platform-compatibility.js";
import { isPluginToolSelected, normalizePluginSelection } from "../../runtime/plugins/selection.js";
import { readPluginSelection } from "../plugin-management-service.js";

export type BundledAccountId = "gmail" | "google-calendar";
export type Projection = Record<string, unknown>;
export type HomeErrorClass = abstract new (...args: never[]) => Error & { httpStatus: number };
export interface AccountHomeService {
  status(): Promise<Projection>;
  attempt(attemptId: string): Promise<Projection>;
  connect(client: unknown): Promise<{ attemptId: string; authorizationUrl: string }>;
  cancel(attemptId: string): Promise<void>;
  disconnect(identity?: string): Promise<void>;
  dispose(): void;
}

export function loadBundledHomePlugin<T>(id: BundledAccountId): T {
  const file = resolveContainedPluginFile({
    pluginRoot: resolveBundledRuntimeRoot(),
    configuredPath: `./plugins/${id}/src/index.cjs`,
    label: `Bundled ${id} plugin`,
  });
  const bundled = createRequire(import.meta.url)(file) as { default: T };
  return bundled.default;
}

export function hasBundledHomeAccess(id: BundledAccountId, tools: readonly string[], rootDir: string, configPath?: string): boolean {
  const bundledRoot = resolveBundledRuntimeRoot();
  const relativePath = `./plugins/${id}/plugin.json`;
  const candidate = join(bundledRoot, relativePath);
  if (!existsSync(candidate)) return false;
  const manifestPath = resolveContainedPluginFile({ pluginRoot: bundledRoot, configuredPath: relativePath, label: `Bundled ${id} manifest` });
  const consumerManifest = join(rootDir, relativePath);
  if (existsSync(consumerManifest) && realpathSync(consumerManifest) !== manifestPath) return false;
  const manifest = parseAgentPluginManifest(JSON.parse(readFileSync(manifestPath, "utf8")), id);
  if (!resolvePluginPlatformCompatibility(manifest).supported) return false;
  const source = inspectRuntimeConfigFileWithMeta(rootDir, configPath);
  const selection = normalizePluginSelection(readPluginSelection(source.config.plugins));
  const capabilities = manifest.extensions[ABOT_RUNTIME_EXTENSION].capabilities;
  return tools.every(toolName =>
    Object.hasOwn(capabilities, toolName) && isPluginToolSelected({ pluginId: id, toolName, selection }));
}

import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveBundledRuntimeRoot } from "../runtime/plugins/bundled-root.js";
import type { DiscoveredAgentPluginManifest } from "../runtime/plugins/discovered-manifest.js";

function isDirectBundledManifest(path: string): boolean {
  try {
    return realpathSync(path) === path;
  } catch {
    return false;
  }
}

/** Public plugin directories are exact entries in the installed Runtime's npm files list. */
export function onboardingPluginSource(bundledRoot?: string): (plugin: DiscoveredAgentPluginManifest) => boolean {
  try {
    const root = realpathSync(bundledRoot ?? resolveBundledRuntimeRoot());
    const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (!Array.isArray(files)) return () => false;
    const publishedPaths = new Set<unknown>(files);
    return ({ manifest, manifestPath }) => {
      if (!publishedPaths.has(`plugins/${manifest.name}/`)) return false;
      const bundledManifest = join(root, "plugins", manifest.name, "plugin.json");
      return manifestPath === bundledManifest && isDirectBundledManifest(bundledManifest);
    };
  } catch {
    return () => false;
  }
}

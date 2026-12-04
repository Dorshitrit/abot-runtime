import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isTestModule } from "./module-graph.js";

// These are process/browser entrypoints, not ordinary imported modules.
const PROCESS_ENTRYPOINTS = [
  "index.ts", "agent-bridge.ts", "src/web-ui/server.ts", "src/model-gateway/server.ts",
  "src/web-ui/app/app.js", "src/cli/host-companion-entry.ts",
  "src/cli/windows-companion-store-entry.ts", "src/runtime/command-sandbox/bridge/guest-entry.ts",
];

// src/model-gateway/README.md documents these historical compatibility facades.
// Internal reference counts cannot establish that external users have migrated.
const COMPATIBILITY_ENTRYPOINTS = [
  "src/model-gateway/model-registry.ts", "src/model-gateway/structured-output.ts",
  "src/model-gateway/invocation-profile-policy.ts", "src/model-gateway/stream-normalizer.ts",
  "src/model-gateway/providers/openai-adapter.ts", "src/model-gateway/providers/ollama-adapter.ts",
  "src/model-gateway/provider-envelope-budget.ts", "src/model-gateway/providers/openai.ts",
];

// Invoked by launchers/developers rather than package.json commands. Some are
// private diagnostics and deliberately absent from the public snapshot.
const OPERATIONAL_ENTRYPOINTS = [
  "scripts/reconcile-smoke-request.ts", "scripts/build-windows-companion-store.ts",
  "scripts/probe-supervisor-decision.ts", "scripts/wait-smoke-api-ready.ts",
  "scripts/probe-worker-capability-decision.ts", "scripts/probe-worker-multi-outcome-completion.ts",
  "scripts/probe-worker-capability-reentry.ts", "scripts/runtime-service-web-ui.ts",
  "plugins/gmail/account.cjs", "plugins/gmail/home-ui/feature.js",
  "plugins/google-calendar/account.cjs", "plugins/google-calendar/home-ui/feature.js",
  "scripts/probe-worker-decision.ts", "examples/minimal-runtime-composition.ts",
  "examples/runtime-library-host.ts",
];

export function packageScriptEntrypoints(
  scripts: Readonly<Record<string, string>>,
  paths: ReadonlySet<string>,
  prefix = "",
): string[] {
  const roots: string[] = [];
  for (const command of Object.values(scripts)) {
    for (const match of command.matchAll(/(?:^|[\s"'])(?:\.\/)?((?:scripts|src)\/[\w./-]+\.[cm]?[jt]s)\b/g)) {
      const path = posix.join(prefix, match[1]);
      if (paths.has(path) && !isTestModule(path)) roots.push(path);
    }
  }
  return roots;
}

export function discoverSourceEntrypoints(root: string, paths: readonly string[]): string[] {
  const pathSet = new Set(paths);
  const roots = [...PROCESS_ENTRYPOINTS, ...COMPATIBILITY_ENTRYPOINTS];
  for (const path of roots) {
    if (!pathSet.has(path)) throw new Error(`Declared source entrypoint is missing: ${path}`);
  }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const addPackageTargets = (value: unknown): void => {
    if (typeof value === "string") {
      const source = value.replace(/^\.\/dist\//, "").replace(/\.js$/, ".ts");
      if (pathSet.has(source)) roots.push(source);
      return;
    }
    if (value && typeof value === "object") Object.values(value).forEach(addPackageTargets);
  };
  addPackageTargets(pkg.exports);
  addPackageTargets(pkg.bin);
  addPackageTargets(pkg.main);
  roots.push(...packageScriptEntrypoints(pkg.scripts ?? {}, pathSet));
  roots.push(...OPERATIONAL_ENTRYPOINTS.filter((path) => pathSet.has(path)));
  const plugins = new Set<string>();
  for (const path of paths) {
    if (!path.startsWith("plugins/")) continue;
    const pluginRoot = path.split("/").slice(0, 2).join("/");
    if (plugins.has(pluginRoot)) continue;
    plugins.add(pluginRoot);
    if (!existsSync(join(root, pluginRoot, "plugin.json"))) continue;
    const manifest = JSON.parse(readFileSync(join(root, pluginRoot, "plugin.json"), "utf8"));
    const entry = manifest.extensions?.["ai.abot.runtime"]?.entrypoint;
    if (typeof entry !== "string") continue;
    for (const path of [posix.join(pluginRoot, entry), `${pluginRoot}/source/index.ts`]) {
      if (pathSet.has(path)) roots.push(path);
    }
    const packagePath = join(root, pluginRoot, "package.json");
    if (!existsSync(packagePath)) continue;
    const pluginPackage = JSON.parse(readFileSync(packagePath, "utf8"));
    roots.push(...packageScriptEntrypoints(pluginPackage.scripts ?? {}, pathSet, pluginRoot));
  }
  return [...new Set(roots)];
}

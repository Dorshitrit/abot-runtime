import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverSourceEntrypoints } from "./source-usage/entrypoints.js";
import { buildModuleGraph, findUnreachableModules, type SourceModule } from "./source-usage/module-graph.js";

const root = process.cwd();
const modules: SourceModule[] = [];
function collect(path: string): void {
  const absolute = join(root, path);
  if (!existsSync(absolute)) return;
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (["node_modules", "dist", ".git", "coverage"].includes(entry.name)) continue;
    const child = path ? `${path}/${entry.name}` : entry.name;
    if (entry.isDirectory()) collect(child);
    if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(child)) {
      modules.push({ path: child, text: readFileSync(join(root, child), "utf8") });
    }
  }
}
for (const directory of ["src", "scripts", "plugins", "tests", "examples"]) collect(directory);
for (const path of ["index.ts", "agent-bridge.ts"]) {
  if (existsSync(join(root, path))) modules.push({ path, text: readFileSync(join(root, path), "utf8") });
}
const paths = modules.map((module) => module.path);
const unreachable = findUnreachableModules(buildModuleGraph(modules), discoverSourceEntrypoints(root, paths));
if (unreachable.length > 0) {
  console.error("Modules without a production entrypoint (test-only references do not count):");
  console.error(unreachable.map((path) => `  ${path}`).join("\n"));
  console.error("Trace dynamic/public uses before removing code; register a real entrypoint when required.");
  process.exitCode = 1;
} else {
  console.log(`Source reachability passed (${modules.length} modules; documented compatibility entries preserved).`);
}

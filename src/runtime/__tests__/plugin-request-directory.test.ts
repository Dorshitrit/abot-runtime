import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ToolCall } from "../../capabilities/tool-types.js";
import type { RuntimeConfig } from "../ports.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { bindRequestToolRegistry } from "../capabilities/request-bound-tool-registry.js";
import {
  loadConfiguredRuntimePlugins,
  runtimePluginsToToolModules,
} from "../plugins/loader.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";

const fixtureRoots: string[] = [];

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  resetDebugLoggerConfig();
  await Promise.all(
    fixtureRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function writeProject(directory: string, marker: string): Promise<void> {
  await mkdir(join(directory, "src"), { recursive: true });
  await Promise.all([
    writeFile(join(directory, "needle.json"), JSON.stringify({ [`needle ${marker}`]: true })),
    writeFile(
      join(directory, "marker.json"),
      JSON.stringify({ [marker]: true }),
    ),
    writeFile(
      join(directory, "src", "app.ts"),
      `export function ${marker}() {}\n`,
    ),
    writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name: marker, scripts: { [marker]: "echo fixture" } }),
    ),
  ]);
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "plugin-request-directory-"));
  fixtureRoots.push(root);
  const agentWorkDir = join(root, "configured");
  const workspaceDir = join(root, "workspace");
  const projectA = join(agentWorkDir, "project-a");
  const projectB = join(agentWorkDir, "project-b");
  await Promise.all([
    writeProject(agentWorkDir, "configuredOnly"),
    writeProject(projectA, "projectAOnly"),
    writeProject(projectB, "projectBOnly"),
    writeProject(workspaceDir, "workspaceOnly"),
  ]);
  await mkdir(join(agentWorkDir, "sibling-trap"));
  await writeFile(
    join(agentWorkDir, "sibling-trap", "needle-trap.txt"),
    "needle siblingTrap\n",
  );
  const config: RuntimeConfig = {
    runtimeId: "plugin-request-directory-test",
    agentBridgeUrl: "ws://127.0.0.1:1",
    modelGatewayUrl: "http://127.0.0.1:1",
    requestRunner: { configPath: join(root, "request-runner.json") },
    plugins: {
      allow: ["local_search", "system_probe"],
    },
    paths: {
      rootDir: root,
      runtimeDir: join(root, "runtime"),
      agentWorkDir,
      workspaceDir,
      sessionsDir: join(root, "sessions"),
      attachmentsDir: join(root, "attachments"),
      sharedDir: join(root, "shared"),
      compiledDir: join(root, "compiled"),
      traceFile: join(root, "trace.jsonl"),
    },
  };
  const registry = createConfiguredToolRegistry(
    config,
    runtimePluginsToToolModules(loadConfiguredRuntimePlugins(config)),
  );
  const modelInvoker = { invokeText: vi.fn() };
  const bind = (requestWorkingDirectory?: string) =>
    bindRequestToolRegistry({
      registry,
      modelInvoker,
      requestWorkingDirectory,
    });
  return {
    config,
    registry,
    a: bind(projectA),
    b: bind(projectB),
    ordinary: bind(),
  };
}

function searchProjectMarker(path: string): ToolCall {
  return { tool: "local_search", params: { path, query: "Only", mode: "content" } };
}

describe("bundled plugins with request-scoped working directories", () => {
  test.each(["names", "content"] as const)(
    "%s search stays inside the nested request project and returns reusable paths",
    async (mode) => {
      const { a } = await createFixture();
      const search = await a.execute({
        tool: "local_search",
        params: { path: ".", query: "needle", mode, max_results: 20 },
      });
      expect(search).toMatchObject({
        ok: true,
        data: { logicalRoot: ".", itemCount: 1 },
      });
      expect(search.content).not.toContain("sibling");
      expect(search.content).not.toContain("project-a/");
      expect(search.content).not.toContain("project-b");
      const returnedPath = search.content.match(
        /^- (needle\.json)(?::1:.*)?$/m,
      )?.[1];
      expect(returnedPath).toBe("needle.json");
      const read = await a.execute({
        tool: "local_search",
        params: { path: returnedPath, query: "needle", mode: "content" },
      });
      expect(read.ok).toBe(true);
      expect(read.content).toContain("needle projectAOnly");
      expect(read.content).not.toContain("configuredOnly");
    },
  );

  test("project search keeps nested files and manifests inside the request root", async () => {
    const { a } = await createFixture();
    const result = await a.execute({
      tool: "local_search",
      params: { path: ".", query: "Only", mode: "content" },
    });
    expect(result).toMatchObject({
      ok: true,
      data: { logicalRoot: ".", itemCount: 4 },
    });
    for (const file of ["marker.json", "needle.json", "package.json", "src/app.ts"]) {
      expect(result.content).toContain(`- ${file}:1:`);
    }
    expect(result.content).toContain("projectAOnly");
    expect(result.content).not.toContain("projectBOnly");
    expect(result.content).not.toContain("sibling-trap");
    expect(result.content).not.toContain("configuredOnly");
  });

  test.each(["marker.json", "src/app.ts"])(
    "%s isolates concurrent requests sharing one loaded registry",
    async (path) => {
      const call = searchProjectMarker(path);
      const { config, a, b, ordinary } = await createFixture();
      const beforeConfig = JSON.stringify(config);
      const beforeCwd = process.cwd();
      const results = await Promise.all([
        a.execute(call),
        b.execute(call),
        ordinary.execute(call),
      ]);
      for (const [index, marker] of [
        "projectAOnly",
        "projectBOnly",
        "configuredOnly",
      ].entries()) {
        expect(results[index]).toMatchObject({
          ok: true,
          data: { logicalRoot: path, itemCount: 1 },
        });
        expect(results[index]!.content).toContain(marker);
        for (const other of [
          "projectAOnly",
          "projectBOnly",
          "configuredOnly",
        ].filter((value) => value !== marker)) {
          expect(results[index]!.content).not.toContain(other);
        }
      }
      const repeated = await a.execute(call);
      expect(repeated.content).toContain("projectAOnly");
      expect(JSON.stringify(config)).toBe(beforeConfig);
      expect(process.cwd()).toBe(beforeCwd);
    },
  );

  test("explicit workspace paths retain their configured namespace during a project request", async () => {
    const { a } = await createFixture();
    const search = await a.execute({
      tool: "local_search",
      params: { path: "workspace", query: "needle", mode: "names" },
    });
    expect(search).toMatchObject({
      ok: true,
      data: { logicalRoot: "workspace", itemCount: 1 },
    });
    const needle = search.content.match(/^- (workspace\/needle\.json)$/m)?.[1];
    expect(needle).toBe("workspace/needle.json");
    const paths = [needle!, "workspace/marker.json", "workspace/src/app.ts", "workspace/package.json"];
    await Promise.all(paths.map(async (path) => {
      const result = await a.execute(searchProjectMarker(path));
      expect(result).toMatchObject({
        ok: true,
        data: { logicalRoot: path, itemCount: 1 },
      });
      expect(result.content).toContain("workspaceOnly");
      expect(result.content).not.toContain("projectAOnly");
    }));
  });

  test("disk probes use request-relative paths and preserve the default host root", async () => {
    const { config, registry, a, b, ordinary } = await createFixture();
    await mkdir(join(config.paths.agentWorkDir, "project-a", "request-only"));
    const call = { tool: "system_probe", params: { path: "request-only" } };
    const [selected, other, configured] = await Promise.all([
      a.execute(call),
      b.execute(call),
      ordinary.execute(call),
    ]);
    expect(selected).toMatchObject({
      ok: true,
      data: { diskPath: "request-only", diskStatus: "available" },
    });
    expect(other).toMatchObject({
      ok: false,
      errorCode: "system_probe_path_not_found",
    });
    expect(configured).toMatchObject({
      ok: false,
      errorCode: "system_probe_path_not_found",
    });
    const [requestDefault, directDefault, directRelative] = await Promise.all([
      a.execute({ tool: "system_probe", params: {} }),
      registry.getImplementations().system_probe!({}),
      registry.getImplementations().system_probe!({ path: "src" }),
    ]);
    expect(requestDefault).toMatchObject({ ok: true, data: { diskPath: "/" } });
    expect(directDefault).toMatchObject({ ok: true, data: { diskPath: "/" } });
    expect(directRelative).toMatchObject({
      ok: true,
      data: { diskPath: "src", diskStatus: "available" },
    });
  });

  test("direct plugin calls without execution context keep the configured fallback", async () => {
    const { registry } = await createFixture();
    const search = registry.getImplementations().local_search!;
    for (const path of ["needle.json", "marker.json", "src/app.ts", "package.json"]) {
      const result = await search(searchProjectMarker(path).params);
      expect(result).toMatchObject({
        ok: true,
        data: { logicalRoot: path, itemCount: 1 },
      });
      expect(result.content).toContain("configuredOnly");
      expect(result.content).not.toContain("projectAOnly");
      expect(result.content).not.toContain("projectBOnly");
    }
  });
});

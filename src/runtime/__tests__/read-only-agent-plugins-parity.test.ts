import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";

import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { loadBundledPluginEntrypoint } from "./public-plugin-test-support.js";

const rootDir = process.cwd();
const temporaryRoots: string[] = [];

type Handler = (
  params: Record<string, unknown>,
  context?: Readonly<Record<string, unknown>>,
) => Promise<Record<string, unknown>>;

function loadManifest(pluginName: string) {
  const raw = JSON.parse(
    readFileSync(join(rootDir, "plugins", pluginName, "plugin.json"), "utf-8"),
  ) as unknown;
  return parseAgentPluginManifest(raw, pluginName);
}

function loadEntrypoint(pluginName: string) {
  return loadBundledPluginEntrypoint<
    Readonly<Record<string, unknown>>,
    Readonly<{ handlers: Readonly<Record<string, Handler>> }>
  >(pluginName);
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "read-only-plugin-parity-"));
  const agentWorkDir = join(root, "agent-work");
  const workspaceDir = join(root, "workspace");
  await Promise.all(
    [agentWorkDir, workspaceDir].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  temporaryRoots.push(root);
  return {
    root,
    agentWorkDir,
    workspaceDir,
    context: {
      sharedState: { runtimePaths: { agentWorkDir, workspaceDir } },
      runtimePathResolver: createRuntimeToolPathResolver({
        agentWorkDir,
        workspaceDir,
      }),
    },
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("read-only Agent Plugins parity", () => {
  test("local-search declares its bounded read-only contract", () => {
    const extension = loadManifest("local-search").extensions[ABOT_RUNTIME_EXTENSION];

    expect(extension.catalogGroups).toEqual(["read"]);
    expect(extension.capabilities.local_search).not.toHaveProperty("routingCapability");
    expect(extension.capabilities.local_search).not.toHaveProperty("developmentRoles");
    expect(extension.capabilities.local_search.operations.search_local_files).not.toHaveProperty("effect");
    expect(extension.capabilities.local_search).toMatchObject({
      runtimePathBindings: ["search_local_files", "search_file_names"].map(operationId => ({
        operationId, param: "path", base: "worker_working_directory", default: ".",
      })),
      skills: ["local_search_skill"],
      operations: {
        search_file_names: {
          protocol: "local_name_search_v1",
          fixedParams: { name_lookup: true },
          approval: "request_policy",
        },
        search_local_files: {
          input: {
            type: "object",
            additionalProperties: false,
            properties: {
              query: { type: "string", minLength: 1, maxLength: 1024 },
              path: { type: "string", minLength: 0, maxLength: 4096 },
              mode: { type: "string", enum: ["names", "content", "both"] },
              case_sensitive: { type: "boolean" },
              max_results: { type: "integer", minimum: 1, maximum: 200 },
            },
            required: ["query"],
          },
          approval: "request_policy",
        },
      },
    });
    expect(extension.capabilities.local_search.description).toEqual(
      expect.any(String),
    );
    expect(
      extension.capabilities.local_search.operations.search_local_files.summary,
    ).toEqual(expect.any(String));
    const entrypoint = loadEntrypoint("local-search")({
      runtimePathResolver: createRuntimeToolPathResolver({
        agentWorkDir: rootDir,
        workspaceDir: rootDir,
      }),
    });
    expect(Object.keys(entrypoint)).toEqual(["handlers"]);
    expect(Object.keys(entrypoint.handlers)).toEqual(["local_search"]);
  });

  test("local-search resolves relative and workspace paths from configured roots", async () => {
    const fixture = await createFixture();
    await mkdir(join(fixture.agentWorkDir, "src"));
    await writeFile(
      join(fixture.agentWorkDir, "src", "invoice-service.ts"),
      "export const invoiceStatus = 'ready';\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentWorkDir, "src", "report:2026:final.txt"),
      "colon-path-token: detail:2026:kept\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentWorkDir, "src", "line\nbreak.txt"),
      "newline-path-token\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentWorkDir, "src", "-dash-file.txt"),
      "dash-path-token\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.workspaceDir, "architecture.md"),
      "bounded context contract\n",
      "utf-8",
    );
    const handler = loadEntrypoint("local-search")(fixture.context).handlers
      .local_search;

    const rootSearch = await handler?.(
      { query: "invoice", mode: "both", max_results: 10 },
      fixture.context,
    );
    expect(rootSearch).toMatchObject({
      ok: true,
      data: {
        hasData: true,
        mode: "both",
      },
      actions: [{ type: "inspect_target", target: "." }],
    });
    expect(rootSearch?.content).not.toContain("Search root:");
    expect(rootSearch?.content).toContain("- src/invoice-service.ts");
    expect(rootSearch?.content).toContain(
      "- src/invoice-service.ts:1:export const invoiceStatus = 'ready';",
    );
    expect(JSON.stringify(rootSearch)).not.toContain(fixture.agentWorkDir);

    const relative = await handler?.(
      { query: "invoice", path: "src", mode: "names" },
      fixture.context,
    );
    expect(relative).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "names" },
      actions: [{ type: "inspect_target", target: "src" }],
    });
    expect(relative?.content).not.toContain("Search root: src");
    expect(relative?.content).toContain("- src/invoice-service.ts");
    expect(relative?.content).not.toContain("- ./invoice-service.ts");
    expect(JSON.stringify(relative)).not.toContain(fixture.agentWorkDir);

    const colonDirectory = await handler?.(
      { query: "colon-path-token", path: "src", mode: "content" },
      fixture.context,
    );
    expect(colonDirectory).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "content" },
    });
    expect(colonDirectory?.content).toContain(
      "- src/report:2026:final.txt:1:colon-path-token: detail:2026:kept",
    );

    const colonFile = await handler?.(
      {
        query: "colon-path-token",
        path: "src/report:2026:final.txt",
        mode: "content",
      },
      fixture.context,
    );
    expect(colonFile).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "content" },
    });
    expect(colonFile?.content).toContain(
      "- src/report:2026:final.txt:1:colon-path-token: detail:2026:kept",
    );
    expect(colonFile?.content).not.toContain(
      "report:2026:final.txt:2026:final.txt",
    );

    const newlineContent = await handler?.(
      { query: "newline-path-token", path: "src", mode: "content" },
      fixture.context,
    );
    expect(newlineContent).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "content" },
    });
    expect(newlineContent?.content).toContain(
      "- src/line\\nbreak.txt:1:newline-path-token",
    );
    expect(newlineContent?.content).not.toContain("src/line\nbreak.txt");

    const newlineName = await handler?.(
      { query: "break", path: "src", mode: "names" },
      fixture.context,
    );
    expect(newlineName).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "names" },
    });
    expect(newlineName?.content).toContain("- src/line\\nbreak.txt");
    expect(newlineName?.content).not.toContain("src/line\nbreak.txt");

    const leadingDashName = await handler?.(
      {
        query: "dash-file",
        path: "src/-dash-file.txt",
        mode: "names",
      },
      fixture.context,
    );
    expect(leadingDashName).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "names" },
    });
    expect(leadingDashName?.content).toContain("- src/-dash-file.txt");
    expect(JSON.stringify(colonDirectory)).not.toContain(fixture.agentWorkDir);
    expect(JSON.stringify(colonFile)).not.toContain(fixture.agentWorkDir);
    expect(JSON.stringify(newlineContent)).not.toContain(fixture.agentWorkDir);
    expect(JSON.stringify(newlineName)).not.toContain(fixture.agentWorkDir);
    expect(JSON.stringify(leadingDashName)).not.toContain(fixture.agentWorkDir);

    const workspace = await handler?.(
      { query: "bounded context", path: "workspace", mode: "content" },
      fixture.context,
    );
    expect(workspace).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1, mode: "content" },
      actions: [{ type: "inspect_target", target: "workspace" }],
    });
    expect(workspace?.content).not.toContain("Search root: workspace");
    expect(workspace?.content).toContain(
      "workspace/architecture.md:1:bounded context contract",
    );
    expect(workspace?.content).not.toContain(
      "- architecture.md:1:bounded context contract",
    );
    expect(JSON.stringify(workspace)).not.toContain(fixture.workspaceDir);
  });

  test("local-search qualifies matches under a named effective Worker scope exactly once", async () => {
    const fixture = await createFixture();
    await mkdir(join(fixture.agentWorkDir, "Project"));
    await writeFile(
      join(fixture.agentWorkDir, "Project", "index.html"),
      "<main>worker scope</main>\n",
      "utf-8",
    );
    const handler = loadEntrypoint("local-search")(fixture.context).handlers
      .local_search;

    // A runtimePathBinding qualifies raw `.` under Worker WD=`Project` to the
    // effective plugin control `Project`. Matches retain that logical scope
    // exactly once, while the non-reusable search-root value remains omitted.
    const result = await handler?.(
      { query: "worker scope", path: "Project", mode: "content" },
      fixture.context,
    );

    expect(result).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1 },
      actions: [{ type: "inspect_target", target: "Project" }],
    });
    expect(result?.content).not.toContain("Search root: Project");
    expect(result?.content).toContain(
      "Project/index.html:1:<main>worker scope</main>",
    );
    expect(result?.content).not.toContain("Project/Project/");
    expect(JSON.stringify(result?.content)).not.toContain(fixture.agentWorkDir);
  });

  test("local-search reports a missing logical root without leaking its physical resolution", async () => {
    const fixture = await createFixture();
    const handler = loadEntrypoint("local-search")(fixture.context).handlers
      .local_search;

    const result = await handler?.(
      { query: "invoice", path: "missing-root", mode: "both" },
      fixture.context,
    );

    expect(result).toMatchObject({
      ok: false,
      errorCode: "local_search_root_not_found",
    });
    expect(result?.content).toBe(
      "The selected logical search root does not exist.",
    );
    expect(JSON.stringify(result)).not.toContain(fixture.agentWorkDir);
  });

  test("local-search preserves exact reusable paths and rejects ambiguous aliases", async () => {
    const fixture = await createFixture();
    await mkdir(join(fixture.agentWorkDir, "src"));
    await mkdir(join(fixture.agentWorkDir, "workspace"));
    await writeFile(
      join(fixture.agentWorkDir, "src", "internal space.txt"),
      "safe-roundtrip-token\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentWorkDir, " leading-space.txt"),
      "leading-boundary-token\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentWorkDir, "trailing-space.txt "),
      "trailing-boundary-token\n",
      "utf-8",
    );
    await writeFile(
      join(fixture.agentWorkDir, "workspace", "shadow.txt"),
      "reserved-workspace-token\n",
      "utf-8",
    );
    if (process.platform !== "win32") {
      await writeFile(
        join(fixture.agentWorkDir, "back\\slash.txt"),
        "backslash-token\n",
        "utf-8",
      );
    }
    const handler = loadEntrypoint("local-search")(fixture.context).handlers
      .local_search;

    const safe = await handler?.(
      { query: "safe-roundtrip-token", path: "src", mode: "content" },
      fixture.context,
    );
    expect(safe).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1 },
    });
    expect(safe?.content).toContain(
      "src/internal space.txt:1:safe-roundtrip-token",
    );

    const leadingBoundary = await handler?.(
      { query: "leading-boundary-token", path: ".", mode: "content" },
      fixture.context,
    );
    expect(leadingBoundary).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1 },
    });
    expect(leadingBoundary?.content).toContain(
      " leading-space.txt:1:leading-boundary-token",
    );

    const leadingActionTarget = await handler?.(
      {
        query: "leading-boundary-token",
        path: join(fixture.agentWorkDir, " leading-space.txt"),
        mode: "content",
      },
      fixture.context,
    );
    expect(leadingActionTarget).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1 },
    });

    const trailingActionTarget = await handler?.(
      {
        query: "trailing-boundary-token",
        path: join(fixture.agentWorkDir, "trailing-space.txt "),
        mode: "content",
      },
      fixture.context,
    );
    expect(trailingActionTarget).toMatchObject({
      ok: true,
      data: { hasData: true, itemCount: 1 },
    });

    const reservedWorkspace = await handler?.(
      { query: "reserved-workspace-token", path: ".", mode: "content" },
      fixture.context,
    );
    expect(reservedWorkspace).toMatchObject({
      ok: false,
      errorCode: "local_search_path_roundtrip_unsafe",
    });

    const reservedActionTarget = await handler?.(
      {
        query: "reserved-workspace-token",
        path: join(fixture.agentWorkDir, "workspace"),
        mode: "content",
      },
      fixture.context,
    );
    expect(reservedActionTarget).toMatchObject({
      ok: false,
      errorCode: "local_search_path_roundtrip_unsafe",
    });

    if (process.platform !== "win32") {
      const backslash = await handler?.(
        { query: "backslash-token", path: ".", mode: "content" },
        fixture.context,
      );
      expect(backslash).toMatchObject({
        ok: false,
        errorCode: "local_search_path_roundtrip_unsafe",
      });
      expect(JSON.stringify(backslash)).not.toContain(fixture.agentWorkDir);
    }

    for (const result of [
      safe,
      leadingBoundary,
      leadingActionTarget,
      trailingActionTarget,
      reservedWorkspace,
      reservedActionTarget,
    ]) {
      expect(JSON.stringify(result)).not.toContain(fixture.agentWorkDir);
    }
  });

  test("local-search caps output only between complete result entries", async () => {
    const fixture = await createFixture();
    const longDirectory = `long-${"p".repeat(170)}`;
    await mkdir(join(fixture.agentWorkDir, longDirectory));
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        writeFile(
          join(
            fixture.agentWorkDir,
            longDirectory,
            `entry-${String(index).padStart(2, "0")}-${"n".repeat(80)}.txt`,
          ),
          `long-output-token ${"x".repeat(1800)} ENTRY-END-😀\n`,
          "utf-8",
        ),
      ),
    );
    const handler = loadEntrypoint("local-search")(fixture.context).handlers
      .local_search;

    const result = await handler?.(
      {
        query: "long-output-token",
        path: longDirectory,
        mode: "content",
        max_results: 100,
      },
      fixture.context,
    );
    expect(result).toMatchObject({
      ok: true,
      data: { hasData: true, truncation: { truncated: true } },
    });
    const output = String(result?.content);
    const data = result?.data as {
      itemCount: number;
      truncation: { truncated: boolean; returnedItems: number };
    };
    const entries = output.split("\n").filter((line) => line.startsWith("- "));
    expect(data.itemCount).toBeGreaterThan(0);
    expect(data.itemCount).toBeLessThan(40);
    expect(entries).toHaveLength(data.itemCount);
    expect(entries.every((line) => line.endsWith("ENTRY-END-😀"))).toBe(true);
    expect(data.truncation.returnedItems).toBe(data.itemCount);
    expect(output).toContain(`Returned matches: ${data.itemCount} (bounded)`);
    expect(output).toContain("Additional matches were omitted.");
    expect(output).not.toContain("[output truncated]");
    expect(output.length).toBeLessThanOrEqual(32768);
    expect(JSON.stringify(result)).not.toContain(fixture.agentWorkDir);
  });

  test("read-only paths reject traversal and symlink escape", async () => {
    const fixture = await createFixture();
    const outside = await mkdtemp(join(tmpdir(), "read-only-plugin-outside-"));
    temporaryRoots.push(outside);
    await writeFile(join(outside, "secret.txt"), "do not expose", "utf-8");
    await symlink(outside, join(fixture.agentWorkDir, "escape"), "dir");
    const search = loadEntrypoint("local-search")(fixture.context).handlers
      .local_search;
    await expect(
      search?.({ query: "secret", path: "../outside" }, fixture.context),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "runtime_tool_path_outside_configured_roots",
    });
    const escaped = await search?.(
      { query: "secret", path: "escape/secret.txt" },
      fixture.context,
    );
    expect(escaped).toMatchObject({
      ok: false,
      errorCode: "runtime_tool_path_symlink_escape",
    });
    expect(escaped?.content).not.toContain("do not expose");
  });
});

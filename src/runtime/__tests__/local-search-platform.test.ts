import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import createSource from "../../../plugins/local-search/source/index.js";
import type { RuntimePluginEntrypointFactory } from "../../plugin-sdk/index.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { loadBundledPluginEntrypoint } from "./public-plugin-test-support.js";
import {
  createPortablePluginFixture,
  removePortablePluginFixtures,
} from "./windows-portable-plugins-fixture.js";

const createBundle = loadBundledPluginEntrypoint<
  Parameters<RuntimePluginEntrypointFactory>[0],
  ReturnType<RuntimePluginEntrypointFactory>
>("local-search");
afterEach(removePortablePluginFixtures);

describe.each([
  ["source", createSource],
  ["bundle", createBundle],
] as const)("local search platform contract (%s)", (name, create) => {
  async function fixture() {
    const context = await createPortablePluginFixture("local-search");
    const root = context.runtimePaths.agentWorkDir;
    await mkdir(root);
    await mkdir(context.runtimePaths.workspaceDir);
    return { context, root, search: create(context).handlers.local_search! };
  }

  const forms = ["relative", "backslashes", "absolute"] as const;
  const cases = process.platform === "win32" && name === "bundle"
    ? forms.filter(form => form !== "absolute")
    : forms;
  test.each(cases)(
    "searches %s paths with Unicode and spaces",
    async (form) => {
      const { root, search } = await fixture();
      const project = join(root, "projects", "שלום project");
      await mkdir(project, { recursive: true });
      const file = join(project, "needle שלום.txt");
      await writeFile(file, "first line\nneedle content\n");
      const paths = {
        relative: "projects/שלום project",
        backslashes: "projects\\שלום project",
        absolute: project,
      };
      const result = await search({
        path: paths[form],
        query: "needle",
        mode: "both",
      });
      expect(result).toMatchObject({
        ok: true,
        data: { itemCount: 2, logicalRoot: "projects/שלום project" },
      });
      expect(result.content).toContain(
        "projects/שלום project/needle שלום.txt:2:needle content",
      );
      expect(result.content).not.toContain(root);
      expect(await readFile(file, "utf8")).toBe("first line\nneedle content\n");
    },
    30_000,
  );

  test("returns files below matching folders once and keeps joint lookup filename-only", async () => {
    const { root, search } = await fixture();
    const folder = join(root, "Archive");
    await mkdir(join(folder, "notes"), { recursive: true });
    await writeFile(join(folder, "index.txt"), "");
    await writeFile(join(folder, "notes", "draft.txt"), "");
    await writeFile(join(folder, "archive.txt"), "");
    await writeFile(join(root, "other.txt"), "");

    const result = await search({ query: "archive", path: ".", mode: "names" });
    expect(result).toMatchObject({ ok: true, data: { itemCount: 3 } });
    expect(result.content).toContain("Archive/index.txt");
    expect(result.content).toContain("Archive/notes/draft.txt");
    expect(result.content).toContain("Archive/archive.txt");
    const page = await search({ query: "archive", mode: "names", max_results: 1 });
    expect(page).toMatchObject({
      ok: true, data: { itemCount: 1, truncation: { sourceTruncated: true } },
    });

    const lookup = await search({ query: "archive", name_lookup: true });
    expect(lookup).toMatchObject({ ok: true, data: { itemCount: 1 } });
    expect(JSON.parse(lookup.content)).toEqual({
      matches: ["Archive/archive.txt"],
      truncated: false,
    });
  }, 30_000);

  test("returns only files below the selected root and explains an empty folder", async () => {
    const { root, search } = await fixture();
    await mkdir(join(root, "project", "receipts"), { recursive: true });
    await mkdir(join(root, "receipts"));
    await writeFile(join(root, "receipts", "outside.txt"), "");
    const result = await search({ path: "project", query: "receipts", mode: "names" });
    expect(result).toMatchObject({ ok: true, data: { itemCount: 0 } });
    expect(result.content).toContain("Empty folders are not listed.");
    expect(result.content).not.toContain("outside.txt");
  }, 20_000);

  test("matches nested folder names literally and respects case and exclusions", async () => {
    const { root, search } = await fixture();
    for (const path of ["docs/Box[1]", "docs/Box1", "draft/box[1]", "dist/Box[1]"]) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, "notes.txt"), "");
    }
    const result = await search({ query: "Box[1]", mode: "both", case_sensitive: true });
    expect(result).toMatchObject({ ok: true, data: { itemCount: 1 } });
    expect(result.content).toContain("docs/Box[1]/notes.txt");

    const insensitive = await search({ query: "box[1]", mode: "names" });
    expect(insensitive).toMatchObject({ ok: true, data: { itemCount: 2 } });
    expect(insensitive.content).toContain("draft/box[1]/notes.txt");
    expect(insensitive.content).not.toContain("dist/");
  }, 30_000);

  test("keeps a dot query literal when the search root is a dot", async () => {
    const { root, search } = await fixture();
    await writeFile(join(root, "README"), "");
    await writeFile(join(root, "notes.txt"), "");
    const result = await search({ query: ".", path: ".", mode: "names" });
    expect(result).toMatchObject({ ok: true, data: { itemCount: 1 } });
    expect(result.content).toContain("notes.txt");
  }, 20_000);

  test("searches an individual file literally without shell expansion", async () => {
    const { root, search } = await fixture();
    const query = 'needle "quoted" & $literal \\';
    await writeFile(join(root, "one file.txt"), query + "\n");
    const result = await search({
      path: "one file.txt",
      query,
      mode: "content",
    });
    expect(result).toMatchObject({ ok: true, data: { itemCount: 1 } });
    expect(result.content).toContain("one file.txt:1:");
    expect(result.content).toContain(query);
  }, 20_000);

  test.skipIf(process.platform === "win32")(
    "rejects a non-UTF-8 filename when the filesystem supports creating it",
    async ({ skip }) => {
      const { root, search } = await fixture();
      const filename = Buffer.concat([
        Buffer.from(join(root, "needle-")),
        Buffer.from([0xff]),
      ]);
      try {
        await writeFile(filename, "needle\n");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EILSEQ") throw error;
        skip("The fixture filesystem rejects non-UTF-8 filenames.");
        return;
      }
      for (const mode of ["names", "content"]) {
        const result = await search({ query: "needle", path: ".", mode });
        expect(result).toMatchObject({
          ok: false,
          errorCode: "local_search_result_encoding_unsupported",
        });
        expect(JSON.stringify(result)).not.toContain(root);
      }
    },
  );

  test("preserves workspace and request-specific authority", async () => {
    const { context, root, search } = await fixture();
    await writeFile(join(root, "needle-default.txt"), "default");
    await writeFile(
      join(context.runtimePaths.workspaceDir, "needle-workspace.txt"),
      "workspace",
    );
    const workspace = await search({
      path: "workspace",
      query: "needle",
      mode: "names",
    });
    expect(workspace).toMatchObject({ ok: true, data: { itemCount: 1 } });
    expect(workspace.content).toContain("workspace/needle-workspace.txt");
    const requestRoot = join(context.rootDir, "request");
    await mkdir(requestRoot);
    await writeFile(join(requestRoot, "needle-request.txt"), "request");
    const request = await search(
      { query: "needle", mode: "names" },
      {
        runtimePathResolver: createRuntimeToolPathResolver({
          ...context.runtimePaths,
          agentWorkDir: requestRoot,
        }),
      },
    );
    expect(request).toMatchObject({ ok: true, data: { itemCount: 1 } });
    expect(request.content).toContain("needle-request.txt");
    expect(request.content).not.toContain("needle-default.txt");
    for (const path of [requestRoot, "../request"]) {
      expect(await search({ query: "needle", path })).toMatchObject({
        ok: false,
        errorCode: expect.stringMatching(/^runtime_tool_path_/),
      });
    }
  }, 30_000);

  test("excludes ignored folders and junctions from content and path matches", async () => {
    const { context, root, search } = await fixture();
    for (const folder of [".git", "node_modules", ".runtime"]) {
      await mkdir(join(root, folder));
      await writeFile(join(root, folder, "needle-secret.txt"), "needle secret");
    }
    const outside = join(context.rootDir, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "needle-outside.txt"), "needle outside");
    await symlink(
      outside,
      join(root, "redirect"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const result = await search({ query: "needle", mode: "content" });
    expect(result).toMatchObject({ ok: true, data: { itemCount: 0 } });
    expect(result.content).not.toContain("secret");
    expect(result.content).not.toContain("outside");
    for (const query of [".runtime", "redirect"]) {
      expect(await search({ query, mode: "names" })).toMatchObject({
        ok: true, data: { itemCount: 0 },
      });
    }
    expect(await search({ path: "redirect", query: "needle" })).toMatchObject({
      ok: false,
      errorCode: expect.stringMatching(/^runtime_tool_path_/),
    });
  }, 30_000);

  test("bounds streamed results and reports truncation", async () => {
    const { root, search } = await fixture();
    await writeFile(join(root, "large.txt"), "needle line\n".repeat(50_000));
    const result = await search({
      query: "needle",
      mode: "content",
      max_results: 3,
    });
    expect(result).toMatchObject({
      ok: true,
      data: { itemCount: 3, truncation: { sourceTruncated: true } },
    });
    expect(result.content).toContain("large.txt:3:needle line");
    expect(result.content).not.toContain("large.txt:4:needle line");
  }, 20_000);

  test("does not start a search after cancellation", async () => {
    const { search } = await fixture();
    const controller = new AbortController();
    controller.abort();
    expect(
      await search({ query: "needle" }, { abortSignal: controller.signal }),
    ).toMatchObject({ ok: false, errorCode: "local_search_failed" });
  });
});

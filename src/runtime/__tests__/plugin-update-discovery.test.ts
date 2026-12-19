import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PublicHttpClient } from "../../shared/public-http/public-http.js";
import { PluginUpdateChecker } from "../plugins/installation/marketplace-updates.js";
import {
  communityManifest,
  pluginSource,
} from "./support/plugin-installation-fixture.js";

let root: string;
const pluginId = "community-example";
const updated = {
  repository: pluginSource.repository,
  path: "",
  pluginId,
  ref: "b".repeat(40),
  version: "1.10.0",
};
const catalogPath = () => join(root, ".runtime", "plugin-update-catalog.json");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-updates-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

async function prepare(
  id = pluginId,
  source: unknown = pluginSource,
  version = "1.9.0",
) {
  const dir = join(root, "plugins", id);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "plugin.json"),
    JSON.stringify({ ...communityManifest(id), version }),
  );
  await writeFile(
    join(dir, "src/index.cjs"),
    'throw new Error("Do not execute")',
  );
  if (source === null) return;
  await writeFile(
    join(dir, ".abot-install.json"),
    JSON.stringify({
      schemaVersion: 1,
      installedAt: "2026-12-10T12:00:00Z",
      digest: "f".repeat(64),
      source,
    }),
  );
}

function transport(payload: unknown) {
  return vi.fn<PublicHttpClient["get"]>(async ({ url }) => {
    const body = Buffer.from(JSON.stringify(payload));
    return {
      status: 200,
      requestedUrl: url,
      finalUrl: url,
      body,
      bytesRead: body.length,
      headers: {},
      partialContent: false,
    };
  });
}

test("one catalog request for all plugins without any installed data, code or archives", async () => {
  await prepare();
  await prepare("another-local-plugin", { ...pluginSource, path: "extras" });
  await prepare("absent-from-feed");
  const get = transport({
    plugins: [
      { ...updated, secrets: ["private-detail"] },
      {
        ...updated,
        pluginId: "another-local-plugin",
        path: "extras",
        ref: pluginSource.ref,
      },
    ],
  });
  const { updates } = await new PluginUpdateChecker({ get }).check(root, false);
  expect(updates).toEqual([
    {
      pluginId: "absent-from-feed",
      installedRef: pluginSource.ref,
      status: "unlisted",
    },
    {
      pluginId: "another-local-plugin",
      installedRef: pluginSource.ref,
      status: "current",
    },
    {
      pluginId,
      installedRef: pluginSource.ref,
      status: "available",
      ref: updated.ref,
      version: updated.version,
    },
  ]);
  expect(get).toHaveBeenCalledExactlyOnceWith({
    url: "https://abot-ai.com/api/v1/marketplace/plugins",
    headers: { Accept: "application/json" },
    followRedirects: false,
    maxBytes: expect.any(Number),
    timeoutMs: expect.any(Number),
  });
  const cached = await readFile(catalogPath(), "utf8");
  for (const field of [
    "absent-from-feed",
    "private-detail",
    "installedRef",
    "digest",
  ])
    expect(cached).not.toContain(field);
});

test("nothing to check for local plugins or invalid receipts", async () => {
  await prepare("bundled", null);
  await prepare("missing-commit", { ...pluginSource, ref: "main" });
  const get = transport({});
  expect(
    (await new PluginUpdateChecker({ get }).check(root, true)).updates,
  ).toEqual([]);
  expect(get).not.toHaveBeenCalled();
});

test.each([
  { repository: "https://github.com/someone/else" },
  { path: "elsewhere" },
  { pluginId: "wrong-id" },
  { ref: "main" },
  { ref: "b".repeat(39) },
  { repository: "https://github.com/../wrong" },
])(
  "unmatched or unpinned listing %j never selects a replacement",
  async (change) => {
    await prepare();
    const get = transport({ plugins: [{ ...updated, ...change }] });
    const { updates } = await new PluginUpdateChecker({ get }).check(
      root,
      true,
    );
    expect(updates).toEqual([
      { pluginId, installedRef: pluginSource.ref, status: "unlisted" },
    ]);
  },
);

test.each(["1.9.0", "experimental", "1.10.0-rc.1", null])(
  "a new commit alone does not imply a newer version (%s)",
  async (version) => {
    await prepare();
    const get = transport({ plugins: [{ ...updated, version }] });
    const { updates } = await new PluginUpdateChecker({ get }).check(
      root,
      true,
    );
    expect(updates[0]).toMatchObject({ status: "different", ref: updated.ref });
  },
);

test("a known downgrade is never offered as an upgrade", async () => {
  await prepare();
  const get = transport({ plugins: [{ ...updated, version: "1.8.0" }] });
  const { updates } = await new PluginUpdateChecker({ get }).check(root, true);
  expect(updates[0]).toEqual({
    pluginId,
    installedRef: pluginSource.ref,
    version: "1.8.0",
    status: "different",
  });
});

test("coalesces simultaneous checks, caches public entries for 24h, and recomputes installed state", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await prepare();
  const get = transport({ plugins: [updated] });
  const checker = new PluginUpdateChecker({ get });
  const [first, second] = await Promise.all([
    checker.check(root, false),
    checker.check(root, false),
  ]);
  expect(first).toEqual(second);
  expect(first.updates[0].status).toBe("available");
  expect(get).toHaveBeenCalledTimes(1);
  await prepare(
    pluginId,
    { ...pluginSource, ref: updated.ref },
    updated.version,
  );
  vi.setSystemTime(first.checkedAt + 86_399_999);
  const restarted = new PluginUpdateChecker({ get });
  const cached = await restarted.check(root, false);
  expect(cached.checkedAt).toBe(first.checkedAt);
  expect(cached.updates[0].status).toBe("current");
  expect(get).toHaveBeenCalledTimes(1);
  vi.setSystemTime(first.checkedAt + 86_400_000);
  await restarted.check(root, false);
  expect(get).toHaveBeenCalledTimes(2);
  await Promise.all([restarted.check(root, true), restarted.check(root, true)]);
  expect(get).toHaveBeenCalledTimes(3);
});

test("bad responses fail safely, retries coalesce, manual refresh can recover", async () => {
  await prepare();
  const get = transport({ plugins: [updated] });
  const checker = new PluginUpdateChecker({ get });
  get.mockRejectedValueOnce(new Error("private detail"));
  await expect(checker.check(root, false)).rejects.toMatchObject({
    code: "plugin_update_check_failed",
    message: expect.not.stringContaining("private detail"),
  });
  await expect(checker.check(root, false)).rejects.toMatchObject({
    code: "plugin_update_check_failed",
  });
  expect(get).toHaveBeenCalledTimes(1);
  const good = await checker.check(root, true);
  const response = await transport({ plugins: [] })({ url: "" });
  get.mockResolvedValueOnce({ ...response, partialContent: true });
  await expect(checker.check(root, true)).rejects.toMatchObject({
    code: "plugin_update_check_failed",
  });
  expect(await checker.check(root, false)).toEqual(good);
  expect(get).toHaveBeenCalledTimes(3);
});

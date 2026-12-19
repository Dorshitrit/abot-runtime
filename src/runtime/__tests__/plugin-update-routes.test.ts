import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, test, vi } from "vitest";
import { PluginManagementRoutes } from "../../web-ui/local-runtime/plugin-management-routes.js";
import { withConfigurationActivationSource } from "../../web-ui/local-runtime/configuration-activation-source.js";
import { installedRemovalFixture } from "./support/plugin-removal-fixture.js";
import {
  communityArchive,
  communityManifest,
} from "./support/plugin-installation-fixture.js";

afterEach(() => vi.unstubAllGlobals());

async function request(
  routes: PluginManagementRoutes,
  endpoint: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  let status = 0;
  let result: any;
  const handled = await routes.handle({
    method: "POST",
    route: "runtime/plugins/updates/" + endpoint,
    body,
    request: {
      headers: {
        host: "localhost",
        "content-type": "application/json",
        ...headers,
      },
      socket: {},
    } as IncomingMessage,
    response: {
      writeHead(code: number) {
        status = code;
      },
      end(message: string) {
        result = JSON.parse(message);
      },
    } as unknown as ServerResponse,
  });
  expect(handled).toBe(true);
  return { status, result };
}

test("Installed checks and update actions require same-origin JSON", async () => {
  const f = await installedRemovalFixture();
  const routes = new PluginManagementRoutes({ rootDir: f.rootDir });
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const endpoint of ["check", "review", "apply"]) {
    expect(
      (await request(routes, endpoint, {}, { origin: "https://example.com" }))
        .status,
    ).toBe(403);
    expect(
      (await request(routes, endpoint, {}, { "content-type": "text/plain" }))
        .status,
    ).toBe(415);
  }
  expect(fetcher).not.toHaveBeenCalled();
});

test("reviews a chosen branch and applies only the reviewed commit through the normal route", async () => {
  const f = await installedRemovalFixture();
  const apply = vi.fn((revision, change) =>
    withConfigurationActivationSource(
      f.configPath,
      async (preparation) => {
        preparation.prepareConfiguration();
        return { status: "ready" };
      },
      revision,
      f.rootDir,
      change,
    ),
  );
  const routes = new PluginManagementRoutes({
    rootDir: f.rootDir,
    applyPluginUpdate: apply,
  });
  const sha = "b".repeat(40);
  const archive = await communityArchive({
    manifest: { ...communityManifest(), version: "2.0.0" },
  });
  const fetcher = vi.fn(async (url: string) =>
    url.includes("codeload")
      ? new Response(new Uint8Array(archive))
      : new Response(JSON.stringify({ sha })),
  );
  vi.stubGlobal("fetch", fetcher);
  const preview = await request(routes, "review", {
    ...f.input,
    ref: "stable",
  });
  expect(preview.status).toBe(200);
  expect(preview.result.review.source.ref).toBe(sha);
  expect(apply).not.toHaveBeenCalled();
  const { reviewId, digest } = preview.result.review;
  const input = { ...f.input, reviewId, digest, ref: sha };
  expect((await request(routes, "apply", input)).status).toBe(400);
  expect(apply).not.toHaveBeenCalled();
  const updated = await request(routes, "apply", { ...input, confirmed: true });
  expect(updated.status).toBe(200);
  expect(updated.result.activation.status).toBe("ready");
  expect(updated.result.plugins).toContainEqual(
    expect.objectContaining({ id: f.input.pluginId, version: "2.0.0" }),
  );
  expect(apply).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls.map(([url]) => url.split("/").at(-1))).toEqual([
    "stable",
    sha,
    sha,
    sha,
  ]);
});

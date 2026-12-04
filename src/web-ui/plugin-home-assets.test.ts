import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { servePluginHomeAsset } from "./plugin-home-assets.js";

let server: Server;
let origin: string;
beforeAll(async () => {
  server = createServer(async (request, response) => {
    if (!await servePluginHomeAsset(request, response, new URL(request.url!, "http://localhost").pathname))
      response.writeHead(418).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
});

it("delivers the bundled Gmail Home modules and stylesheet with their browser MIME types", async () => {
  for (const file of ["feature.js", "transport.js", "tile.js", "wizard.js", "home.css"]) {
    const response = await fetch(`${origin}/plugin-home/gmail/${file}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(file.endsWith(".css") ? "text/css" : "javascript");
    expect(await response.text()).not.toBe("");
  }
});

it.each(["gmail", "google-calendar/home-ui"])("serves the complete %s browser module graph before sign-in", async directory => {
  const entry = new URL(`/plugin-home/${directory}/feature.js`, origin);
  const modules = new Set([entry.href]);
  for (const url of modules) {
    const asset = await fetch(url);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    for (const match of (await asset.text()).matchAll(/from "([^"]+)"/g)) {
      modules.add(new URL(match[1]!, url).href);
    }
  }
  expect([...modules].some(url => url.endsWith("/account-preview.js"))).toBe(true);
  expect([...modules].some(url => url.endsWith("/account-card.js"))).toBe(true);
  const styles = new Set([new URL("./home.css", entry).href]);
  for (const url of styles) {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/css");
    for (const match of (await response.text()).matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) {
      styles.add(new URL(match[1]!, url).href);
    }
  }
  expect([...styles].some(url => url.endsWith("/account-card.css"))).toBe(true);
});

it("keeps account code, unregistered plugins and writes outside the static mount", async () => {
  for (const asset of ["gmail/account.cjs", "gmail/plugin.json", "other/feature.js", "google-calendar/account.cjs", "google-calendar/account/oauth.cjs", "google-calendar/home-ui/../plugin.json"]) {
    expect((await fetch(`${origin}/plugin-home/${asset}`)).status).toBe(404);
  }
  expect((await fetch(`${origin}/plugin-home/gmail/feature.js`, { method: "POST" })).status).toBe(405);
  expect((await fetch(`${origin}/unrelated`)).status).toBe(418);
});

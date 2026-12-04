import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CalendarHomeRoutes } from "./calendar-routes.js";

let root: string, config: string, base: string, server: Server, routes: CalendarHomeRoutes;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "abot-calendar-route-"));
  config = join(root, "selection.json");
  routes = new CalendarHomeRoutes(root, () => config);
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (!await routes.handle(url.pathname.slice(1), req, res, url)) res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/runtime/google-calendar/`;
});
afterEach(async () => {
  routes?.dispose();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  if (root) await rm(root, { recursive: true, force: true });
});

it("loads only the installed Calendar service and checks the read grant for the Home preview", async () => {
  expect(await (await fetch(base + "status")).json()).toMatchObject({ available: true, connected: false });
  expect((await fetch(base + "upcoming")).status).toBe(400);
  expect((await fetch(base + "upcoming?identity=old")).status).toBe(409);
  const day = (body: unknown) => fetch(base + "day", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const date = {identity:"old", day:"2027-02-10", timeZone:"UTC"};
  expect((await day({...date, pageToken:"a".repeat(2048)})).status).toBe(409);
  expect((await day({...date, pageToken:"a".repeat(3072)})).status).toBe(413);
  expect((await day({...date, day:"2027-02-30"})).status).toBe(400);
  expect((await fetch(base + "status", { headers: { origin: "https://example.org" } })).status).toBe(403);
  expect((await fetch(base + "create_event", { method: "POST" })).status).toBe(404);

  await writeFile(config, JSON.stringify({ plugins: { deny: ["calendar_list_events"] } }));
  expect(await (await fetch(base + "status")).json()).toMatchObject({ available: false, connected: false });
  expect((await fetch(base + "upcoming?identity=old")).status).toBe(403);
  expect((await day(date)).status).toBe(403);
  expect((await fetch(base + "disconnect", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  })).status).toBe(200);
});

import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { ProjectChangesError } from "../contracts.js";
import { ProjectRestoreRoutes } from "../restore-routes.js";

it("binds requests to a local browser, bounded selections and explicit confirmation", async () => {
  const service = {
    list: vi.fn(async () => []), files: vi.fn(async () => [{ id: "one", path: "one.txt" }]),
    preview: vi.fn(async () => ({ revision: "v1", files: [] })),
    apply: vi.fn(async () => ({ applied: ["one"], unchanged: [], failed: [] })),
  };
  const routes = new ProjectRestoreRoutes(service);
  const server = createServer((request, response) => {
    const route = new URL(request.url!, "http://localhost").pathname.slice(1);
    void routes.handle(route, request, response);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  onTestFinished(async () => { server.closeAllConnections(); server.close(); await once(server, "close"); });
  const port = server.address(); if (!port || typeof port === "string") throw new Error("Missing fixture port.");
  const origin = "http://127.0.0.1:" + port.port;
  const root = origin + "/chat/project-changes/restore-points";
  const query = "?environment=dev&sessionId=chat";
  const json = { origin, "content-type": "application/json" };
  const input = { pointId: "point", fileIds: ["one"], revision: "v1", confirmed: true };
  const post = (action: string, body: unknown, headers: Record<string, string> = json) =>
    fetch(root + "/" + action + query, { method: "POST", headers, body: JSON.stringify(body) });

  const points = await fetch(root + query);
  expect(points.status).toBe(200); expect(points.headers.get("cache-control")).toBe("private, no-store");
  expect(service.list).toHaveBeenCalledWith("dev", "chat");
  const work = origin + "/agents/work-folder-restore-points";
  expect((await fetch(work + query)).status).toBe(400);
  expect((await fetch(root + query + "&agentId=abot")).status).toBe(400);
  expect((await fetch(work + query + "&agentId=abot")).status).toBe(200);
  expect(service.list).toHaveBeenLastCalledWith("dev", "chat", "abot");
  expect((await fetch(root + "/files" + query + "&pointId=point")).status).toBe(200);
  expect((await fetch(root + "/files" + query + "&pointId=point&path=foo")).status).toBe(400);
  expect((await post("preview", { pointId: "point", fileIds: ["one"] })).status).toBe(200);
  expect((await post("apply", input, { "content-type": "application/json" })).status).toBe(403);
  expect((await post("apply", input, { ...json, origin: "https://elsewhere.example" })).status).toBe(403);
  expect((await post("apply", input, { ...json, "sec-fetch-site": "same-site" })).status).toBe(403);
  expect((await post("apply", input, { ...json, "content-type": "text/plain" })).status).toBe(415);
  for (const invalid of [{ ...input, confirmed: false }, { ...input, fileIds: ["one", "one"] },
    { ...input, directory: "/another/project" }, { ...input, fileIds: Array.from({ length: 33 }, (_, i) => String(i)) }])
    expect((await post("apply", invalid)).status).toBe(400);
  expect(service.apply).not.toHaveBeenCalled();
  service.apply.mockRejectedValueOnce(new ProjectChangesError("project_restore_stale", "Preview again.", 409));
  const stale = await post("apply", input);
  expect(stale.status).toBe(409); expect(await stale.json()).toMatchObject({ error: "project_restore_stale" });
  expect(await (await post("apply", input)).json()).toMatchObject({ ok: true, result: { applied: ["one"] } });
  expect(service.apply).toHaveBeenCalledWith("dev", "chat", "point", ["one"], "v1");
});

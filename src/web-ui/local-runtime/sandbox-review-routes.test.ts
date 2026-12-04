import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { saveSandboxChanges } from "../../runtime/command-sandbox/review/store.js";
import { prepareSessionWorkspace } from "../../runtime/command-sandbox/workspace/session.js";
import { stageSandboxWorkspace } from "../../runtime/command-sandbox/workspace/stage.js";
import { handleSandboxReviews } from "./sandbox-review-routes.js";

test("requires same-origin local navigation and a fresh confirmation for the exact file selected", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "abot-sandbox-review-ui-")));
  const state = join(root, "command-sandbox"), project = join(root, "project"), scratch = join(root, "staging");
  const base = "http://localhost:8080";
  async function request(query: string, method = "GET", body = "", extra: Record<string,string> = {}) {
    const headers = {host: "localhost:8080", "sec-fetch-site": "same-origin", "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate", origin: base, "sec-fetch-user": "?1", "content-type": "application/x-www-form-urlencoded",
      "content-length": String(Buffer.byteLength(body)), ...extra};
    const req = Object.assign(Readable.from([Buffer.from(body)]), {method, headers, rawHeaders: ["Host", headers.host],
      socket: {remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 8080}});
    const res = {statusCode: 200, body: "", headers: new Map<string,string>(),
      setHeader(key: string, value: string) {this.headers.set(key, value);},
      writeHead(code: number) {this.statusCode = code;}, end(value?: string) {this.body = value ?? "";}};
    await handleSandboxReviews("runtime/sandbox-reviews", req as unknown as IncomingMessage, res as unknown as ServerResponse,
      new URL("/web-api/runtime/sandbox-reviews?" + query, base), "dev", () => root);
    return res;
  }
  try {
    await Promise.all([mkdir(project), mkdir(scratch)]);
    const staged = await stageSandboxWorkspace({sourceRoot: project, relativeCwd: ".", scratchParent: scratch, stateDir: state});
    let id: string;
    try {
      id = await saveSandboxChanges(state, project, staged.baseline, ["one.txt","two.txt"].map(path =>
        ({path, before: null, after: "<script>this is text</script>", executable: false})));
    } finally { await staged.dispose(); }
    const query = "id=" + id + "&file=0";
    expect((await request(query, "GET", "", {"sec-fetch-site":"cross-site"})).statusCode).toBe(403);
    expect((await request(query, "GET", "", {"sec-fetch-mode":"cors"})).statusCode).toBe(403);
    const detail = await request(query);
    expect(detail.body).toContain("&lt;script&gt;");
    const token = /name="confirmation" value="([a-f0-9]{64})"/u.exec(detail.body)?.[1];
    expect(token).toBeDefined();
    const body = "confirmation=" + token;
    expect((await request("id="+id+"&file=1&action=apply", "POST", body)).statusCode).toBe(403);
    expect((await request(query+"&action=apply", "POST", body, {origin:"https://elsewhere.invalid"})).statusCode).toBe(403);
    expect((await request(query+"&action=apply", "POST", body, {"sec-fetch-user":""})).statusCode).toBe(403);
    expect((await request(query+"&action=apply", "POST", body)).statusCode).toBe(303);
    expect((await request(query+"&action=apply", "POST", body)).statusCode).toBe(403);
    expect(await readFile(join(project, "one.txt"), "utf8")).toBe("<script>this is text</script>");

    const session = await prepareSessionWorkspace(state, scratch, "example-session", ".");
    const snapshot = await session.save([{path: "notes.txt", after: "private document", executable: false}], new AbortController().signal);
    const privateQuery = "id=" + snapshot.changeSetId + "&file=0";
    const preview = await request(privateQuery);
    expect(preview.body).toContain("Download file");
    expect(preview.body).not.toContain("Apply this file");
    const download = await request(privateQuery + "&action=download");
    expect(download.body.toString()).toBe("private document");
    expect(download.headers.get("content-disposition")).toContain("notes.txt");
    expect((await request(privateQuery + "&action=download", "GET", "", {"sec-fetch-site":"cross-site"})).statusCode).toBe(403);
    expect((await request(query + "&action=download")).statusCode).toBe(404);
  } finally { await rm(root, {recursive: true, force: true}); }
});

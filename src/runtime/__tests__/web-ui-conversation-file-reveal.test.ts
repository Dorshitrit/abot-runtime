import { request, type IncomingMessage } from "node:http";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFileOutputRootId } from "../../capabilities/file-output-presentation.js";
import { issueReviewShell } from "../../web-ui/local-runtime/sandbox-review-grants.js";
import { createConversationFileFixture, type ConversationFileFixture } from "./support/conversation-file-test-fixture.js";

let fixture: ConversationFileFixture;
const reveal = vi.fn(async (_path: string) => {});
beforeEach(async () => {
  reveal.mockClear();
  fixture = await createConversationFileFixture({platform:"darwin", reveal});
  await writeFile(join(fixture.paths.agentWorkDir, "notes.pdf"), "document fixture");
  const root = await realpath(fixture.paths.agentWorkDir);
  const marker = "b".repeat(64);
  await writeFile(join(root, ".abot-file-output-root"), "abot-file-output-root-v1\n" + marker + "\n");
  await fixture.record({version:1, location:"agent_work", relativePath:"notes.pdf", logicalPath:"notes.pdf", operation:"created",
    rootId:createFileOutputRootId("agent_work", root, await lstat(root, {bigint:true}), marker)});
});
afterEach(async () => { await fixture.close(); });

function openFolder(headers: Record<string, string> = {}, extraQuery = "") {
  const {host, port} = new URL(fixture.origin);
  const shell = issueReviewShell({
    method:"GET", headers:{host, "sec-fetch-site":"none", "sec-fetch-mode":"navigate", "sec-fetch-dest":"document"},
    rawHeaders:["Host", host], socket:{remoteAddress:"127.0.0.1", localAddress:"127.0.0.1", localPort:Number(port)},
  } as IncomingMessage, false);
  expect(shell).toBeDefined();
  const body = "shell=" + shell;
  const path = "/web-api/chat/files/reveal?environment=prod&sessionId=chat&requestId=request&executionId=execution";
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(fixture.origin + path + extraQuery, {method:"POST", headers:{
      origin:fixture.origin, "sec-fetch-site":"same-origin", "sec-fetch-user":"?1", "sec-fetch-dest":"iframe",
      "sec-fetch-mode":"navigate", "content-type":"application/x-www-form-urlencoded", "content-length":body.length,
      ...headers,
    }}, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
    req.once("error", reject);
    req.end(body);
  });
}

test("a local user reveals the original recorded file from its chat turn", async () => {
  expect(await openFolder()).toBe(200);
  expect(reveal).toHaveBeenCalledExactlyOnceWith(join(fixture.paths.agentWorkDir, "notes.pdf"));
});

test("a folder reveal requires user activation and a current receipt; the request cannot supply a path", async () => {
  expect(await openFolder({"sec-fetch-user":"?0"})).toBe(403);
  expect(await openFolder({}, "&path=other.pdf")).toBe(403);
  await fixture.sessions.clearSessionMessages("chat");
  expect(await openFolder()).toBe(404);
  expect(reveal).not.toHaveBeenCalled();
});

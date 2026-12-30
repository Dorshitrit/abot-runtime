import { PassThrough } from "node:stream";
import { afterEach, expect, test } from "vitest";
import { createExecOutputFixture, disposeExecOutputFixtures } from "./support/exec-output-fixture.js";

afterEach(disposeExecOutputFixtures);

test.each([
  ["sandbox_sync_original_changed", "changed while the command ran"],
  ["sandbox_sync_checkpoint_limit", "1 MiB per file or 16 MiB per command"],
  ["sandbox_sync_checkpoint_unavailable", "could not save a complete restore point"],
  ["sandbox_sync_publication_changed", "earlier changes"],
] as const)("exec_wait retains only the safe work folder failure for %s", async (code, reason) => {
  const fixture = await createExecOutputFixture({yieldAfterMs: 12});
  const stdout = new PassThrough(), stderr = new PassThrough();
  let reject!: (error: Error) => void;
  const completion = new Promise<never>((_, fail) => { reject = fail; });
  fixture.context.commandSandbox = {start: async () => ({stdout, stderr, completion, cancel() {}})};
  const request = fixture.createRequest();
  const running = await request.handlers.exec({command: "fixture"}, request.executionContext);
  stdout.end("guest output");
  stderr.end();
  reject(Object.assign(new Error(code), {workspace: {fileReceiptId: "private path"}, cause: "private path"}));
  await request.resources.waitForQuiescence();
  const saved = JSON.stringify(request.resources.snapshot());
  expect(saved).not.toContain("private path");
  const restored = fixture.createRequest(JSON.parse(saved));
  const result = await restored.handlers.exec_wait({
    process_id: running.data!.processId, cursor: running.data!.nextCursor,
  }, restored.executionContext);
  expect(result).toMatchObject({ok: false, stdout: "guest output", errorCode: "exec_sandbox_failed",
    data: {processStatus: "sandbox_failed"}});
  expect(result.change).toBeUndefined();
  expect(result.data).not.toHaveProperty("appliedFiles");
  for (const text of [result.error, result.content]) expect(text).toContain(reason);
  expect(JSON.stringify(result)).not.toMatch(/private path|sandbox_sync_/u);
  expect(() => fixture.createRequest(JSON.parse(saved.replace(code, "arbitrary")))).toThrow("exec_terminal_snapshot_invalid");
});

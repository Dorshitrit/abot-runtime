import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { projectSandboxWriteReceipt } from "../../plugin-sdk/sandbox-write-receipt.js";
import { saveConversationFiles } from "../command-sandbox/review/conversation-files.js";
import { createSandboxFileWriteReader } from "../command-sandbox/review/file-writes.js";

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), "abot-review-writes-"))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function receipt(temporary = false) {
  const changes = ["site/index.html", "site/styles.css", "site/app.js", "site/products.json",
    "removed.txt", "pending.txt", "../unsafe"].map(path => ({
    path, after: path === "removed.txt" ? null : path === "site/app.js" ? "" : "private file body", executable: false,
  }));
  const applied = new Set(changes.map(change => change.path).filter(path => path !== "pending.txt"));
  const id = await saveConversationFiles(join(root, "command-sandbox"), "session", "request", changes,
    new Map([["site/index.html", true], ["removed.txt", true]]), temporary, undefined, undefined, applied);
  return projectSandboxWriteReceipt({
    workspace: { includedFiles: 2, excludedInputs: 0, excludedOutputs: 0, fileReceiptId: id,
      ...(temporary ? { temporary: true as const } : {}) },
    appliedFiles: applied.size,
  }).data;
}

test("a host receipt supplies only confirmed project writes, including empty or modified files", async () => {
  const read = createSandboxFileWriteReader(root, "session", "request");
  const data = await receipt();
  expect(await read(data)).toEqual({
    paths: ["site/index.html", "site/styles.css", "site/app.js", "site/products.json"], omitted: 1,
  });
  expect(await createSandboxFileWriteReader(root, "session", "another")(data)).toBeUndefined();
  expect(await createSandboxFileWriteReader(root, "another", "request")(data)).toBeUndefined();
});

test("temporary, unavailable or mismatched receipts cannot supply project write evidence", async () => {
  const read = createSandboxFileWriteReader(root, "session", "request");
  const data = await receipt(true);
  const files = data.eventMeta!.sandboxFiles;
  expect(await read(data)).toBeUndefined();
  expect(await read({ eventMeta: { sandboxFiles: { ...files, temporary: false } } })).toBeUndefined();
  expect(await read({ eventMeta: { sandboxFiles: { source: "local", temporary: false,
    fileReceiptId: "a".repeat(64), paths: ["unverified.txt"] } } })).toBeUndefined();
  expect(await read({ appliedFiles: 4 })).toBeUndefined();
  expect(await read(undefined)).toBeUndefined();
});

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { eaFixture } from "./support/filesystem-ea-fixture.js";
import { filePayloadFixture, filePayloadInput, filePayloadSource } from "./support/execution-file-payload-fixture.js";
import { buildFilePayloadInput } from "../request/execution-file-payload/context.js";

const fixtures: Awaited<ReturnType<typeof eaFixture>>[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.dispose())); });

async function setup(original: string, permission: "ask" | "full_access" = "full_access") {
  const fixture = await eaFixture();
  fixtures.push(fixture);
  const request = await fixture.request({ permission });
  const path = "source.txt";
  const file = join(fixture.paths.agentWorkDir, path);
  await writeFile(file, original);
  async function observe(selectors: Record<string, unknown> = {}) {
    const read = await request.port.execute({ tool: "read_text", params: { path, ...selectors } });
    const rangeRef = read.data?.range_ref;
    if (typeof rangeRef !== "string") throw new Error("expected_complete_range");
    return { path, range_ref: rangeRef };
  }
  return { fixture, request, file, path, observe };
}

test("appends a fragment to a whole-file selection and exposes only a bounded Unicode anchor to the author", async () => {
  const original = "\uFEFF:root {\r\n" + "  --token: 1;\r\n".repeat(440) + "}\r\n🙂" + "x".repeat(255);
  const delta = "\r\n/* Shortlist */\r\n";
  const { request, file, observe } = await setup(original);
  const controls = await observe({ start_byte: 0, max_bytes: 24_000 });
  const insert = await request.prepareBody("insert_text_after", controls, delta);
  const expectedSuffix = "x".repeat(255);
  expect(insert.source.context).toMatchObject({ mode: "append_after", anchorSuffix: expectedSuffix });
  expect(insert.source.context).not.toHaveProperty("sourceText");
  const f = await filePayloadFixture();
  const modelInput = buildFilePayloadInput(f.request, filePayloadInput([], { preparedPayload: insert.source }));
  expect(JSON.parse(filePayloadSource(modelInput.messages)!.content)).toMatchObject({
    mode: "append_after", coverage: "selected_range_suffix", anchorSuffix: expectedSuffix,
  });
  expect(JSON.stringify(modelInput.messages)).not.toContain("--token");
  const outcome = await insert.prepared.execute();
  if (outcome.status !== "executed") throw new Error("expected_insert");
  expect(outcome.result.ok).toBe(true);
  expect(await readFile(file)).toEqual(Buffer.from(original + delta));
  const fresh = { path: controls.path, range_ref: outcome.result.data?.range_ref };
  const following = await request.prepareBody("edit_text", fresh, "");
  expect(following.source.context.sourceText).toBe(delta);
  expect(await following.prepared.execute()).toMatchObject({ result: { ok: true } });
  expect(await readFile(file)).toEqual(Buffer.from(original));
});

test("after a restored approval, inserts only at the selected middle boundary and preserves unrelated bytes", async () => {
  const original = "before\r\n🙂\r\nafter";
  const { fixture, request, observe, file } = await setup(original, "ask");
  const controls = await observe({ start_byte: Buffer.byteLength("before\r\n"), max_bytes: 4 });
  const edit = await request.prepareBody("insert_text_after", controls, " + more");
  const restored = await fixture.request({ state: request.state.snapshot(), permission: "ask" });
  const prepared = await restored.executor.restore(edit.prepared.snapshot);
  if (prepared.status !== "prepared" || !prepared.approvalRequest) throw new Error("expected_approval");
  prepared.applyApprovalDecision({ approvalId: prepared.approvalRequest.approvalId,
    actionFingerprint: prepared.actionFingerprint, decision: { approved: true } });
  expect(await prepared.execute()).toMatchObject({ result: { ok: true } });
  expect(await readFile(file, "utf8")).toBe("before\r\n🙂 + more\r\nafter");
});

test("empty insertion preserves the anchor and rejects stale source, operation or range substitution", async () => {
  const { fixture, request, file, observe } = await setup("prefix\nlast line");
  const controls = await observe({ start_line: 1, end_line: 1 });
  const other = await observe({ start_line: 2, end_line: 2 });
  const insert = await request.prepareBody("insert_text_after", controls, "");
  const replace = request.executor.operations.find(({ operation }) => operation.operationId === "edit_text")!;
  expect(await request.executor.prepare({ handle: replace.handle, controls, payload: insert.payload }))
    .toMatchObject({ status: "rejected" });
  expect(await request.executor.prepare({ handle: insert.projection.handle, controls: other, payload: insert.payload }))
    .toMatchObject({ status: "rejected" });
  expect(await insert.prepared.execute()).toMatchObject({ result: { ok: true, data: { stateAlreadySatisfied: true } } });
  expect(await readFile(file, "utf8")).toBe("prefix\nlast line");
  await writeFile(join(fixture.paths.agentWorkDir, "other.txt"), "prefix\nlast line");
  await expect(request.prepareBody("insert_text_after", { path: "other.txt", range_ref: controls.range_ref }, "x"))
    .rejects.toMatchObject({ code: "ea_range_invalid" });
  const stale = await request.prepareBody("insert_text_after", controls, "new");
  await writeFile(file, "external change");
  expect(await stale.prepared.execute()).toMatchObject({ result: { ok: false, errorCode: "filesystem_target_changed" } });
  expect(await readFile(file, "utf8")).toBe("external change");
});

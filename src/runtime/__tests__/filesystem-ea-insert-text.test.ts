import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { eaFixture } from "./support/filesystem-ea-fixture.js";
import { filePayloadFixture, filePayloadInput, filePayloadSource } from "./support/execution-file-payload-fixture.js";
import { buildFilePayloadInput } from "../request/execution-file-payload/context.js";
import { createRegisteredToolActionFingerprint } from "../adapters/registered-tool-normal-invocations/shared/action-fingerprint.js";
import { digest } from "../../../plugins/filesystem-ea/source/snapshot.js";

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
  const insert = await request.prepareBody("insert_text_after", { ...controls, placement: "inline" }, delta);
  const expectedSuffix = "x".repeat(255);
  expect(insert.source.context).toMatchObject({ mode: "append_after", anchorSuffix: expectedSuffix });
  expect(insert.source.context).not.toHaveProperty("sourceText");
  const f = await filePayloadFixture();
  const contract = insert.projection.operation.payload!;
  const modelInput = buildFilePayloadInput(f.request, filePayloadInput([], { preparedPayload: insert.source,
    contract: { ...contract, minBytes: contract.minBytes ?? 0 } }));
  const assignment = modelInput.messages.find(message => message.content.includes('"kind":"execution_file_assignment_v1"'));
  expect(JSON.parse(assignment!.content).instructions).toBe(contract.instructions);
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
  const edit = await request.prepareBody("insert_text_after", { ...controls, placement: "inline" }, " + more");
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
  const controls = { ...await observe({ start_line: 1, end_line: 1 }), placement: "inline" };
  const other = { ...await observe({ start_line: 2, end_line: 2 }), placement: "inline" };
  const insert = await request.prepareBody("insert_text_after", controls, "");
  const replace = request.executor.operations.find(({ operation }) => operation.operationId === "edit_text")!;
  expect(await request.executor.prepare({ handle: replace.handle, controls, payload: insert.payload }))
    .toMatchObject({ status: "rejected" });
  expect(await request.executor.prepare({ handle: insert.projection.handle, controls: other, payload: insert.payload }))
    .toMatchObject({ status: "rejected" });
  expect(await insert.prepared.execute()).toMatchObject({ result: { ok: true, data: { stateAlreadySatisfied: true } } });
  expect(await readFile(file, "utf8")).toBe("prefix\nlast line");
  await writeFile(join(fixture.paths.agentWorkDir, "other.txt"), "prefix\nlast line");
  await expect(request.prepareBody("insert_text_after", { ...controls, path: "other.txt" }, "x"))
    .rejects.toMatchObject({ code: "ea_range_invalid" });
  const stale = await request.prepareBody("insert_text_after", controls, "new");
  await writeFile(file, "external change");
  expect(await stale.prepared.execute()).toMatchObject({ result: { ok: false, errorCode: "filesystem_target_changed" } });
  expect(await readFile(file, "utf8")).toBe("external change");
});

test.each([
  { name: "no final LF", original: "first", addition: "\nsecond\n", expected: "first\nsecond" },
  { name: "final LF", original: "first\n", addition: "\nsecond\n", expected: "first\nsecond\n" },
  { name: "internal blank lines", original: "a\r\nb", addition: "  c\n\nd\n", expected: "a\r\nb\r\n  c\r\n\r\nd" },
  { name: "final CRLF", original: "a\r\n", addition: "\r\nc\r\nd\r\n", expected: "a\r\nc\r\nd\r\n" },
  { name: "middle line", original: "a\nb\nc", window: { start_line: 2, end_line: 2 }, addition: "X", expected: "a\nb\nX\nc" },
  { name: "next line", original: "a\r\nb", window: { end_line: 1 }, addition: "\nX\n", expected: "a\r\nX\r\nb" },
  { name: "before existing break", original: "a\r\nb", window: { start_byte: 0, max_bytes: 1 }, addition: "X", expected: "a\r\nX\r\nb" },
  { name: "inside CRLF", original: "a\r\nb", window: { start_byte: 0, max_bytes: 2 }, addition: "X", expected: "a\r\nX\r\nb" },
  { name: "surrounding text", original: "ab", window: { start_byte: 0, max_bytes: 1 }, addition: "X", expected: "a\nX\nb" },
  { name: "existing blank line", original: "a\n\nb", window: { end_line: 1 }, addition: "X", expected: "a\nX\n\nb" },
  { name: "empty file", original: "", addition: "first\n", expected: "first" },
  { name: "BOM only", original: "\uFEFF", addition: "first", expected: "\uFEFFfirst" },
  { name: "no content", original: "hello\n", addition: "", expected: "hello\n" },
  { name: "literal escape in code", original: "// code", addition: 'const lf = "\\n";', expected: '// code\nconst lf = "\\n";' },
])("new_line preserves original bytes and line boundaries: $name", async ({ original, window, addition, expected }) => {
  const { request, file, observe } = await setup(original);
  const controls = { ...await observe(window), placement: "new_line" };
  const insert = await request.prepareBody("insert_text_after", controls, addition);
  const result = await insert.prepared.execute();
  if (result.status !== "executed") throw new Error("expected_insert");
  expect(result.result.ok).toBe(true);
  expect(await readFile(file)).toEqual(Buffer.from(expected));
  const fresh = { path: controls.path, range_ref: result.result.data?.range_ref };
  const inserted = await request.prepareBody("edit_text", fresh, "");
  expect(inserted.source.context.sourceText).toBe(JSON.parse(insert.payload).body);
  expect(await inserted.prepared.execute()).toMatchObject({ result: { ok: true } });
  expect(await readFile(file, "utf8")).toBe(original);
});

test("only an explicit valid placement can bind a new insert, including when approval is restored", async () => {
  const { fixture, request, file, observe } = await setup("a\r\nb", "ask");
  const range = await observe();
  for (const invalid of [range, { ...range, placement: "auto" }, { ...range, placement: null }]) {
    await expect(request.prepareBody("insert_text_after", invalid, "new")).rejects.toThrow("payload_source_controls_invalid");
  }
  const controls = { ...range, placement: "new_line" };
  const { prepared, projection, payload } = await request.prepareBody("insert_text_after", controls, "c\nd\n");
  expect(JSON.parse(payload).body).toBe("\r\nc\r\nd");
  expect(prepared.approvalRequest?.call.params).toMatchObject({ payload, placement: "new_line" });
  expect(await readFile(file, "utf8")).toBe("a\r\nb");
  for (const swapped of [range, { ...range, placement: "inline" }]) {
    expect(await request.executor.prepare({ handle: projection.handle, controls: swapped, payload }))
      .toMatchObject({ status: "rejected" });
  }
  const restored = await fixture.request({ state: request.state.snapshot(), permission: "ask" });
  const snapshot = JSON.parse(JSON.stringify(prepared.snapshot));
  delete snapshot.call.params.placement;
  await expect(restored.executor.restore(snapshot)).rejects.toThrow("registered_tool_snapshot_incompatible");
  const resumed = await restored.executor.restore(prepared.snapshot);
  if (resumed.status !== "prepared" || !resumed.approvalRequest) throw new Error("expected_approval");
  expect(resumed.actionFingerprint).toBe(prepared.actionFingerprint);
  expect(resumed.approvalRequest).toEqual(prepared.approvalRequest);
  resumed.applyApprovalDecision({ approvalId: resumed.approvalRequest.approvalId,
    actionFingerprint: prepared.actionFingerprint, decision: { approved: true } });
  expect(await resumed.execute()).toMatchObject({ result: { ok: true } });
  expect(await readFile(file, "utf8")).toBe("a\r\nb\r\nc\r\nd");
});

test("the prepared byte limit includes plugin separators and CRLF expansion", async () => {
  const { request, file, observe } = await setup("a\r\nb");
  const controls = { ...await observe(), placement: "new_line" };
  const projection = request.executor.operations.find(entry => entry.operation.operationId === "insert_text_after")!;
  const source = await projection.preparePayload!(controls);
  expect(() => source.bind("x".repeat(262_143))).toThrow("payload exceeds");
  expect(() => source.bind("a\n".repeat(100_000))).toThrow("payload exceeds");
  expect(await readFile(file, "utf8")).toBe("a\r\nb");
});

test("a pre-placement approval resumes the sealed insertion without reauthoring or changing the fingerprint", async () => {
  const { fixture, request, file, observe } = await setup("first\r\n", "ask");
  const range = await observe();
  const body = " + literal \\n\n";
  const { prepared, payload, projection } = await request.prepareBody("insert_text_after",
    { ...range, placement: "inline" }, body);
  // Reconstruct the old wire shape and identity with this fixture's real path, version and body.
  const state = JSON.parse(JSON.stringify(request.state.snapshot()));
  const [binding] = state["filesystem-ea.v1"].bindings;
  delete binding.placement;
  const saved = JSON.parse(JSON.stringify(prepared.snapshot));
  delete saved.call.params.placement;
  delete saved.approvalRequest.call.params.placement;
  delete saved.acceptedControls.placement;
  saved.executionIdentity = "ea-file:" + digest(JSON.stringify(binding));
  saved.actionFingerprint = createRegisteredToolActionFingerprint({
    contractVersion: saved.target.contractVersion, operationId: "insert_text_after",
    call: saved.call, executionIdentity: saved.executionIdentity,
  });
  const restored = await fixture.request({ state, permission: "ask" });
  const resumed = await restored.executor.restore(saved);
  if (resumed.status !== "prepared" || !resumed.approvalRequest) throw new Error("expected_approval");
  expect(resumed.snapshot).toEqual(saved);
  const invalid = structuredClone(saved);
  invalid.call.params.payload = payload.replace("literal", "altered");
  await expect(restored.executor.restore(invalid)).rejects.toThrow("registered_tool_snapshot_incompatible");
  const restoredInsert = restored.executor.operations.find(entry =>
    entry.operation.operationId === projection.operation.operationId)!;
  expect(await restored.executor.prepare({ handle: restoredInsert.handle, controls: range, payload }))
    .toMatchObject({ status: "rejected", code: "normal_invocation_input_invalid" });
  resumed.applyApprovalDecision({ approvalId: resumed.approvalRequest.approvalId,
    actionFingerprint: saved.actionFingerprint, decision: { approved: true } });
  expect(await resumed.execute()).toMatchObject({ result: { ok: true } });
  expect(await readFile(file, "utf8")).toBe("first\r\n" + body);
});

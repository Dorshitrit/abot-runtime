import { expect, test } from "vitest";
import {
  createFilePayloadOutputProtocol, FilePayloadAuthorDeclinedError, parseFilePayloadOutput,
} from "../request/execution-file-payload/output.js";

test.each(["", "\uFEFFשלום\r\n", "  no final newline  ", "\n\n", "I cannot perform this edit.\n<<<ABORT example>>>"])(
  "RAW file content preserves exact body bytes without a write frame: %j", (body) => {
    const protocol = createFilePayloadOutputProtocol();
    expect(protocol).not.toHaveProperty("writePrefix");
    for (const ending of ["", "\n", "\r\n"]) {
      expect(parseFilePayloadOutput(body + ending, protocol)).toBe(body + ending);
    }
  },
);

test("lookup frames are invocation-bound controls and never accepted as payload bytes", () => {
  const p = createFilePayloadOutputProtocol(true);
  const wrap = (body: string) => p.lookupPrefix! + body + p.suffix;
  const query = { action: "search_result_text", query: ["red", "blue"] };
  const valid = wrap(JSON.stringify(query));
  expect(parseFilePayloadOutput(valid + "\r\n", p)).toEqual(query);
  for (const output of [
    valid + "content", "\n" + valid, wrap("{"), wrap("null"), wrap(" ".repeat(16_385)),
    wrap('{"action":"search_result_text","query":"a","query":"b"}'),
    wrap('{"action":"read_result_lines","field":"content"}'),
    wrap('{"action":"invoke_capability","capabilityId":"read_text"}'),
    wrap(JSON.stringify({ ...query, path: "a" })), wrap(JSON.stringify({ ...query, query: [] })),
    p.abortPrefix + valid + p.suffix, "prefix" + wrap(JSON.stringify(query)),
  ]) expect(() => parseFilePayloadOutput(output, p)).toThrow("payload_model_output_invalid");
  for (const other of [createFilePayloadOutputProtocol(), createFilePayloadOutputProtocol(true)]) {
    expect(() => parseFilePayloadOutput(valid, other)).toThrow("payload_model_output_invalid");
  }
});

test("an explicit decline carries a bounded reason through the existing EA preparation failure path", () => {
  const protocol = createFilePayloadOutputProtocol();
  expect(() => parseFilePayloadOutput(protocol.abortPrefix + "The selected range lacks the function body." + protocol.suffix, protocol))
    .toThrow(FilePayloadAuthorDeclinedError);
  expect(() => parseFilePayloadOutput(protocol.abortPrefix + "Missing source" + protocol.suffix, protocol))
    .toThrow("File author declined: Missing source");
});

test("retired TOOL frames cannot become file content, even with a stale boundary or surrounding text", () => {
  const p = createFilePayloadOutputProtocol();
  const selection = '{"decision":{"action":"invoke_capability","capabilityId":"read_text","selectionControls":{"path":"source.txt"}}}';
  expect(p).not.toHaveProperty("toolPrefix");
  const legacy = "<<<TOOL 0123456789abcdef>>>\n" + selection + "\n<<<END 0123456789abcdef>>>";
  for (const text of [legacy, " \n" + legacy, "candidate" + legacy, p.evidencePrefix + legacy + p.suffix]) {
    expect(() => parseFilePayloadOutput(text, p)).toThrow("payload_model_output_invalid");
  }
});

test.each(["partial", "missing_end", "extra_text", "mixed", "duplicate", "empty_reason", "long_reason", "wrong_boundary", "mixed_raw"])(
  "rejects %s control output without interpreting it as file bytes", (kind) => {
    const p = createFilePayloadOutputProtocol();
    const abort = p.abortPrefix + "missing source" + p.suffix;
    const outputs: Record<string, string> = {
      partial: p.evidencePrefix.slice(0, -3),
      missing_end: p.evidencePrefix + "candidate", extra_text: abort + "extra",
      mixed: abort + p.evidencePrefix + "{}" + p.suffix, duplicate: abort + abort,
      empty_reason: p.abortPrefix + "  " + p.suffix,
      long_reason: p.abortPrefix + "x".repeat(1025) + p.suffix,
      wrong_boundary: createFilePayloadOutputProtocol().evidencePrefix + "{}" + p.suffix,
      mixed_raw: "candidate" + abort,
    };
    expect(() => parseFilePayloadOutput(outputs[kind]!, p)).toThrow("payload_model_output_invalid");
  },
);

import { expect, test } from "vitest";
import {
  boundText,
  readToolProcessOutput,
  type ToolImplementationOutput,
  type ToolProcessOutputData,
} from "../../plugin-sdk/index.js";
import { processOutputReceipt } from "../orchestration/capability-adapters/process-output-receipt.js";

const stdout = { originalChars: 6, returnedChars: 4, omittedChars: 2, truncated: true };
const stderr = { originalChars: 0, returnedChars: 0, omittedChars: 0, truncated: false };
const outputBounds = { stdout, stderr };

test.each([
  ["queued", "queued"], ["running", "running"], ["completed", "completed"],
  ["aborted", "aborted"], ["cancelled", "cancelled"],
  ["hard_timeout", "timeout"], ["idle_timeout", "timeout"],
  ["stdin_failed", "error"], ["spawn_failed", "error"],
  ["output_storage_failed", "error"], ["sandbox_failed", "error"],
] as const)("the SDK classifies %s without changing the compacted status", (processStatus, status) => {
  const data = { processStatus, outputBounds, privateField: "private" } satisfies ToolProcessOutputData;
  const result = {
    tool: "alternate", ok: processStatus === "completed", content: "Observation",
    stdout: "text", stderr: "", data,
  };
  const before = JSON.stringify(result);
  expect(readToolProcessOutput(result)).toStrictEqual({
    status, ...(processStatus === status ? {} : { reason: processStatus }),
    stdout: { characters: 4, truncated: true }, stderr: { characters: 0, truncated: false },
  });
  expect(processOutputReceipt(result)).toStrictEqual({
    processStatus, outputReceived: true, outputCharacters: 4, outputTruncated: true,
  });
  expect(JSON.stringify(result)).toBe(before);
});

test("unrelated plugin data stays open and never supplies a partial stream observation", () => {
  const ordinary: ToolImplementationOutput = { ok: true, content: "Result" };
  expect(readToolProcessOutput(ordinary)).toBeUndefined();
  for (const processStatus of [null, 0, "unknown", "toString", "__proto__", "constructor"]) {
    const data = { processStatus, outputBounds };
    expect(readToolProcessOutput({ ...ordinary, stdout: "text", stderr: "", data })).toBeUndefined();
  }
  const data = { processStatus: "running", outputBounds };
  expect(readToolProcessOutput({ ...ordinary, stdout: "text", data })).toBeUndefined();
  expect(readToolProcessOutput({ ...ordinary, stderr: "", data })).toBeUndefined();
});

test("a preview marker does not count as returned source text", () => {
  const preview = boundText("abcdefgh", { maxChars: 5, marker: ".." });
  expect(readToolProcessOutput({
    stdout: preview.text, stderr: "",
    data: { processStatus: "completed", outputBounds: { stdout: preview.metadata, stderr } },
  })).toBeUndefined();
});

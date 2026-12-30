import { expect, test } from "vitest";
import { finalizeExecResult, runningResult } from "../../../plugins/exec/source/result-presentation.js";
import { retainedOutputFailure } from "../../../plugins/exec/source/retained-output-failure.js";
import type { ExecProcessSnapshot, PendingExecExecution } from "../../../plugins/exec/source/types.js";
import type { ToolImplementationOutput } from "../../plugin-sdk/index.js";
import { projectToolExecutionResult } from "../../capabilities/tool-result-normalization.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { processOutputReceipt } from "../orchestration/capability-adapters/process-output-receipt.js";

const execution: PendingExecExecution = {
  cwd: { absolutePath: ".", logicalPath: "." }, commandPreview: "example",
  filesystemStateBefore: null, hardTimeoutMs: 5000, idleTimeoutMs: 2500,
};

function stream(text: string, omitted = 0) {
  return {
    text, sawOutput: text.length > 0,
    metadata: {
      truncated: omitted > 0, originalChars: text.length + omitted,
      returnedChars: text.length, omittedChars: omitted,
    },
  };
}

const snapshot: ExecProcessSnapshot = {
  processId: "proc-1", status: "settled", elapsedMs: 1,
  stdout: stream("a🌍", 2), stderr: stream("err"),
};

function stored(output: ToolImplementationOutput, tool: string) {
  const result = projectToolExecutionResult(tool, output);
  const row = normalizeCapabilityAdapterResult({
    kind: "registered_tool_execution_result_v1", authority: "registered_plugin",
    status: "executed", result,
  });
  if (!row.ok || row.value.kind !== "registered_tool_execution_result_v1") throw new Error("invalid receipt");
  expect(JSON.stringify(row.value.result)).toBe(JSON.stringify(result));
  return row.value.result;
}

function expectedBounds(content: string) {
  return {
    maxChars: null, stdout: snapshot.stdout.metadata, stderr: snapshot.stderr.metadata,
    rendered: stream(content).metadata,
  };
}

const expectedCounts = {
  outputReceived: true, outputCharacters: 6, stderrCharacters: 3, outputTruncated: true,
};

test.each(["queued", "running"])("a %s command keeps its cursor, exact evidence and repair policy", phase => {
  for (const operation of ["exec", "exec_wait"] as const) {
    const result = stored(runningResult(operation, {
      ...snapshot, status: "running", queued: phase === "queued" ? true : undefined, nextCursor: 7,
    }, execution), operation);
    expect(result).toMatchObject({ ok: false, errorCode: "exec_process_running" });
    expect(JSON.stringify(result.data)).toBe(JSON.stringify({
      ...(operation === "exec" ? { controlRepair: "unavailable" } : {}),
      processId: "proc-1", processStatus: phase, nextCursor: 7, outputBounds: expectedBounds(result.content),
    }));
    expect(processOutputReceipt(result)).toStrictEqual({ processStatus: phase, ...expectedCounts });
  }
});

test.each([
  ["completed", 0, undefined],
  ["completed", 1, "non_zero_exit"],
  ["cancelled", -1, undefined],
  ["aborted", -1, "exec_aborted"],
  ["hard_timeout", -1, "exec_hard_timeout"],
  ["idle_timeout", -1, "exec_idle_timeout"],
  ["sandbox_failed", -1, "exec_sandbox_failed"],
  ["stdin_failed", -1, "exec_stdin_failed"],
  ["spawn_failed", -1, "exec_spawn_failed"],
] as const)("retains %s with exit %i separately from operation success", async (terminationReason, exitCode, errorCode) => {
  const cancelled = terminationReason === "cancelled";
  const result = stored(await finalizeExecResult({
    execution, snapshot: { ...snapshot, terminationReason, exitCode }, cancellationIsSuccess: cancelled,
  }), cancelled ? "exec_cancel" : "exec");
  expect(result.ok).toBe(errorCode === undefined);
  expect(result.errorCode).toBe(errorCode);
  expect(JSON.stringify(result.data)).toBe(JSON.stringify({
    ...(errorCode ? { controlRepair: "unavailable" } : {}),
    hasData: true, processId: "proc-1", processStatus: terminationReason,
    outputBounds: expectedBounds(result.content), filesystemObservation: { available: false },
  }));
  const original = JSON.stringify(result);
  expect(JSON.stringify(processOutputReceipt(result))).toBe(JSON.stringify({
    processStatus: terminationReason, exitCode, ...expectedCounts,
  }));
  expect(JSON.stringify(result)).toBe(original);
});

test("retained output failure is not an empty process observation", () => {
  const result = stored(retainedOutputFailure({
    ...snapshot, nextCursor: 7, exitCode: -1, terminationReason: "output_storage_failed",
    outputFailure: { code: "storage_error", stdoutBytes: 5, stderrBytes: 3 },
  }), "exec_wait");
  expect(result).toMatchObject({
    ok: false, errorCode: "exec_output_storage_failed",
    data: { controlRepair: "unavailable", processStatus: "settled",
      outputDelivery: "pending", terminationReason: "output_storage_failed" },
  });
  expect(processOutputReceipt(result)).toBeUndefined();
});

test("a saved observation with both verified streams retains its original storage failure reason", () => {
  const result = stored({
    ok: false, content: "Delivery failed.", stdout: snapshot.stdout.text, stderr: snapshot.stderr.text,
    data: { processStatus: "output_storage_failed", outputBounds: expectedBounds("Delivery failed.") },
  }, "process");
  expect(processOutputReceipt(result)).toStrictEqual({ processStatus: "output_storage_failed", ...expectedCounts });
});

test("a summary excerpt and partial metadata cannot establish process stream coverage", () => {
  const outputBounds = expectedBounds("Summary");
  for (const data of [
    { processStatus: "completed", outputTruncated: false, summaryOmittedChars: { stdout: 0, stderr: 0 } },
    { processStatus: "completed", outputBounds: { stdout: outputBounds.stdout } },
    { processStatus: "completed", outputBounds: null },
    { processStatus: "error", outputBounds },
    { processStatus: "timeout", outputBounds },
    { processStatus: "completed", outputBounds: { ...outputBounds, stderr: stream("short").metadata } },
  ]) {
    const result = stored({
      ok: true, content: "Summary", stdout: snapshot.stdout.text, stderr: snapshot.stderr.text, data,
    }, "other");
    expect(processOutputReceipt(result)).toBeUndefined();
  }
});

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY, providerContextOverflowCause } from "../../model-gateway/protocol/provider-context-overflow.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResult } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { fileHandoffFixture } from "./support/execution-file-handoff-fixture.js";
import { compactContinuation, readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

const filename = "target.txt";
const contents = "\ufeffKeep first.\r\nChange this.\r\nKeep last.\r\n";
const originalBytes = Buffer.from(contents);
const replacement = "Changed.\r\n";

function readSelection(narrow: boolean) {
  return { action: "invoke_capability", capabilityId: "read_text",
    selectionControls: { path: filename, ...(narrow ? { start_line: 2, end_line: 2 } : {}) } };
}

type Receipt = Pick<RequestToolResult, "capabilityId" | "outcome" | "observedEffect" | "adapterResult">;

function editSelection(result: Receipt) {
  const read = result.adapterResult;
  const range = read?.kind === "registered_tool_execution_result_v1" && read.result.data?.range_ref;
  if (typeof range !== "string") throw new Error("Expected the plugin's selected range reference.");
  return { action: "invoke_capability", capabilityId: "edit_text",
    operationObjective: "Change the middle line and preserve every other byte.",
    selectionControls: { path: filename, range_ref: range } };
}

const respond = { action: "respond" };
const fixtures: Awaited<ReturnType<typeof fileHandoffFixture>>[] = [];
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  resetDebugLoggerConfig();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()));
});

test.each([
  { failure: "input", code: "payload_context_budget_exceeded", cause: "input budget" },
  { failure: "compaction input", code: "payload_compaction_budget_exceeded", cause: "compaction exceeded its input budget" },
  { failure: "provider input", code: "payload_context_budget_exceeded", cause: "input budget" },
  { failure: "output", code: "payload_output_limit_exceeded", cause: "output limit" },
])("EA receives the $failure limit and can select a narrower file edit", async ({ failure, code, cause }) => {
  const f = await fileHandoffFixture();
  fixtures.push(f);
  const target = join(f.root, filename);
  await writeFile(target, originalBytes);
  const countNormally = f.countInputTokens.getMockImplementation()!;
  let broadCompaction = false;
  f.countInputTokens.mockImplementation(async (input) => {
    const measurement = await countNormally(input);
    const broadEdit = input.modelStep === "execution.file_payload.raw"
      && runtimeCapsule(input.messages, "execution_file_source_v1")?.sourceText === contents;
    if (failure === "compaction input" && broadEdit) {
      broadCompaction = true;
      return { ...measurement!, inputTokens: 32_000 };
    }
    if (broadCompaction && input.modelStep === "context.compact") return { ...measurement!, inputTokens: 50_000 };
    return failure === "input" && broadEdit ? { ...measurement!, inputTokens: 50_000 } : measurement;
  });

  let catalogOpened = false;
  let failedEdit: Receipt | undefined;
  let bytesAfterFailure: Buffer | undefined;
  let recoveredEdit: Receipt | undefined;
  const authoredSources: unknown[] = [];
  f.invoke.mockImplementation(async (input) => {
    if (input.modelStep === "context.compact") {
      const envelope = readCompactionEnvelope(input.messages as readonly ChatMessage[]);
      return { text: JSON.stringify({ continuation: compactContinuation({ currentState: "Read target.txt." }),
        sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Observed the original file.") }), meta: {} };
    }
    if (input.modelStep === "execution.file_payload.raw") {
      const source = runtimeCapsule(input.messages, "execution_file_source_v1")?.sourceText;
      authoredSources.push(source);
      if (source === "Change this.\r\n") return { text: replacement, meta: {} };
      if (failure === "provider input") {
        throw new ModelGatewayInvocationError("http", "Private upstream diagnostic",
          providerContextOverflowCause(PROVIDER_CONTEXT_OVERFLOW_REPORT_ONLY));
      }
      return { text: "partial replacement", meta: { providerCompletionReason: "length" } };
    }
    if (input.modelStep === "execution.response") return { text: "Finished.", meta: {} };
    if (input.modelStep !== "execution.decision") throw new Error(`Unexpected step ${input.modelStep}`);
    broadCompaction = false;
    const lastToolMessage = (input.messages as readonly ChatMessage[]).filter(({ role }) => role === "tool").at(-1);
    const result: Receipt | undefined = lastToolMessage && JSON.parse(lastToolMessage.content).result;
    let decision;
    if (!catalogOpened) {
      catalogOpened = true;
      decision = { action: "search_tools", query: "read edit text" };
    } else if (!result) {
      decision = { ...readSelection(false), keepToolIds: ["edit_text"], workingDirectory: null };
    } else if (result.capabilityId === "read_text") {
      decision = editSelection(result);
    } else if (result.outcome === "failed" && !failedEdit) {
      failedEdit = result;
      bytesAfterFailure = await readFile(target);
      const rejection = result.adapterResult;
      decision = rejection?.kind === "runtime_capability_rejection_v1"
        && ["payload_context_budget_exceeded", "payload_compaction_budget_exceeded", "payload_output_limit_exceeded"].includes(rejection.code)
        ? readSelection(true) : respond;
    } else {
      recoveredEdit = result;
      decision = respond;
    }
    return { text: JSON.stringify({ decision }), meta: {} };
  });

  await expect(runRequestRunner(f.request)).resolves.toMatchObject({ output: "Finished." });
  expect(bytesAfterFailure).toEqual(originalBytes);
  expect(failedEdit).toMatchObject({ capabilityId: "edit_text", outcome: "failed", observedEffect: "none",
    adapterResult: { kind: "runtime_capability_rejection_v1", stage: "before_external_execution", code,
      message: expect.stringContaining(cause) } });
  expect(failedEdit?.adapterResult).toMatchObject({ message: expect.stringContaining("No file was written.") });
  if (failure === "input") {
    expect(failedEdit?.adapterResult).toMatchObject({ message: expect.stringContaining("50000 measured input tokens, 30800 available") });
  } else if (failure === "provider input") {
    expect(failedEdit?.adapterResult).toMatchObject({ message: "The file author input exceeded its input budget. No file was written." });
  }
  expect(authoredSources).toEqual(failure === "input" || failure === "compaction input"
    ? ["Change this.\r\n"] : [contents, "Change this.\r\n"]);
  expect(recoveredEdit).toMatchObject({ capabilityId: "edit_text", outcome: "succeeded", observedEffect: "mutation" });
  expect(await readFile(target)).toEqual(Buffer.from(contents.replace("Change this.\r\n", replacement)));
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildFilePayloadInput } from "../request/execution-file-payload/context.js";
import { createFilePayloadCompactionController } from "../request/execution-file-payload/compaction.js";
import { routeFilePayloadAuthor } from "../request/execution-file-payload/author.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { filePayloadEvidence, filePayloadFixture, filePayloadInput, filePayloadSource, fileWindowResult } from "./support/execution-file-payload-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each(["EXACT_TARGET\r\n", ""])("range evidence keeps selected source %j exact through compaction and replay", async (sourceText) => {
  const f = await filePayloadFixture();
  const original = fileWindowResult("execution-1", "COVERED_BODY");
  const input = filePayloadInput([original], { preparedPayload: {
    authoringContract: "execution_file_v1", context: { path: "selected.txt", mode: "range", sourceText },
  } });
  const projection = buildFilePayloadInput(f.request, input);
  expect(JSON.stringify(projection.messages)).not.toContain("UNREAD_FILE_CONTENT");
  const originalSourceMessage = filePayloadSource(projection.messages);
  expect(JSON.parse(originalSourceMessage!.content)).toMatchObject({
    mode: "range", sourceState: "current_at_payload_preparation",
    coverage: "complete_selected_range", sourceText,
    selectedRangeContentVersion: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  expect(projection.messages.at(-1)).toEqual(originalSourceMessage);
  const assignment = projection.messages.find(({ content }) => content.includes('"kind":"execution_file_assignment_v1"'));
  f.invoke.mockImplementation(async (request) => {
    expect(request.modelStep).toBe("context.compact");
    const envelope = readCompactionEnvelope(request.messages as readonly ChatMessage[]);
    expect(envelope.newSources).toMatchObject([{ sourceRef: "payload-result:execution-1" }]);
    expect(envelope.newSources[0].content).toContain("COVERED_BODY");
    expect(JSON.stringify(envelope.newSources)).not.toContain("EXACT_TARGET");
    expect(JSON.stringify(envelope)).not.toContain("UNREAD_FILE_CONTENT");
    return { text: JSON.stringify({
      sourceDigests: semanticCompactionReplacementSlots(envelope, () => "PRESERVED_TOOL_FACT"),
      continuation: { completed: [], currentState: "Writing the accepted change.", findings: [], evidenceRefs: [],
        artifacts: [], decisions: [], failedApproaches: [], openWork: [], blockers: [], nextStep: "Author the accepted file change." },
    }), meta: {} };
  });
  const controller = createFilePayloadCompactionController(f.request, input, projection);
  const prepared = await controller.getStages()[0]!.prepare(projection.messages);
  expect(prepared.kind).toBe("prepared");
  if (prepared.kind !== "prepared") throw new Error("compaction_not_prepared");
  expect(filePayloadSource(prepared.preparation.messages)).toEqual(originalSourceMessage);
  expect(prepared.preparation.messages.at(-1)).toEqual(originalSourceMessage);
  expect(prepared.preparation.messages).toContainEqual(assignment);
  expect(filePayloadEvidence(prepared.preparation.messages).settledCapabilityResults).toEqual([]);
  expect(JSON.stringify(prepared.preparation.messages)).toContain("PRESERVED_TOOL_FACT");
  expect(JSON.stringify(prepared.preparation.messages)).not.toContain("COVERED_BODY");
  expect(JSON.stringify(prepared.preparation.messages)).not.toContain("UNREAD_FILE_CONTENT");
  await prepared.preparation.commit();
  const snapshot = captureRequestContextCompaction(f.request.contextCompactionStore!);
  expect(projection.resultSourceOverrides).toEqual([]);
  const content = JSON.stringify(original);
  expect(snapshot.sources).toEqual([{
    sourceRef: "payload-result:execution-1", content, sourceFingerprint: hash(content),
  }]);
  expect(JSON.stringify(snapshot)).not.toContain("UNREAD_FILE_CONTENT");

  const restored = restoreRequestContextCompaction(JSON.parse(JSON.stringify(snapshot)));
  const request = deriveTestRequestExecutionScope(f.request, { contextCompactionStore: restored });
  const nextProjection = buildFilePayloadInput(request, input);
  const nextController = createFilePayloadCompactionController(request, input, nextProjection);
  const projected = nextController.project(nextProjection.messages);
  expect(filePayloadSource(projected)).toEqual(originalSourceMessage);
  expect(projected.at(-1)).toEqual(originalSourceMessage);
  expect(JSON.stringify(projected)).not.toContain("UNREAD_FILE_CONTENT");
  expect(filePayloadEvidence(projected).semanticCheckpoint.coveredSources)
    .toEqual(filePayloadEvidence(prepared.preparation.messages).semanticCheckpoint.coveredSources);
  await expect(nextController.getStages()[0]!.prepare(projected)).resolves.toMatchObject({ kind: "unavailable" });
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(captureRequestContextCompaction(restored)).toEqual(snapshot);

  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(JSON.stringify(messages)).not.toContain("COVERED_BODY");
    const query = JSON.stringify({ action: "search_result_text", query: "COVERED" });
    return { text: filePayloadOutput(messages, query, "lookup"), meta: {} };
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(JSON.stringify(messages)).toContain("COVERED_BODY");
    expect((messages as ChatMessage[]).at(-1)).toEqual(originalSourceMessage);
    return { text: "Recovered.", meta: {} };
  });
  const author = routeFilePayloadAuthor(request, { author: vi.fn() }, request.executionPolicy.authority);
  await expect(author.author(input)).resolves.toEqual({ status: "authored", body: "Recovered." });
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(captureRequestContextCompaction(restored)).toEqual(snapshot);
});

test("a fitting file-author input reaches RAW once with its exact observations", async () => {
  const onEvent = vi.fn();
  const f = await filePayloadFixture({ onEvent });
  const observation = fileWindowResult("execution-1", "OBSERVED_FILE_BYTES");
  const input = filePayloadInput([observation]);
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async request => {
    const result = await count(request);
    return request.modelStep === "execution.file_payload.raw" ? { ...result!, inputTokens: 25_949 } : result;
  });
  const body = "The exact authored file.\n";
  f.invoke.mockResolvedValue({ text: body, meta: {} });
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() },
    resolveRequestExecutionPolicy("execution-agent-v1").authority);
  const result = await author.author(input);
  const terminal = onEvent.mock.calls.filter(([name]) =>
    name === "context.compaction.failed" || name === "context.compaction.completed");
  expect(terminal).toEqual([]);
  expect(f.invoke.mock.calls.map(([request]) => request.modelStep)).toEqual(["execution.file_payload.raw"]);
  expect(result).toEqual({ status: "authored", body });
  const original = f.countInputTokens.mock.calls.find(([request]) => request.modelStep === "execution.file_payload.raw")![0];
  const delivered = f.invoke.mock.calls.at(-1)![0].messages as readonly ChatMessage[];
  expect(delivered).toEqual(original.messages);
  expect(JSON.stringify(delivered)).not.toContain("lookupPrefix");
  expect(JSON.stringify(delivered)).toContain("OBSERVED_FILE_BYTES");
  expect(captureRequestContextCompaction(f.request.contextCompactionStore!).checkpoints).toEqual([]);
});

test("one preparation checkpoint cannot redirect another file operation", async () => {
  const f = await filePayloadFixture();
  const first = filePayloadInput();
  const second = filePayloadInput([], { executionId: "another-execution", controls: { path: "other.txt" },
    preparedPayload: { authoringContract: "execution_file_v1", context: { path: "other.txt", mode: "range", sourceText: "OTHER_EXACT_SOURCE" } } });
  const firstController = createFilePayloadCompactionController(f.request, first, buildFilePayloadInput(f.request, first));
  const secondProjection = buildFilePayloadInput(f.request, second);
  const secondController = createFilePayloadCompactionController(f.request, second, secondProjection);
  expect(secondController.getStages()[0]!.scopeId).not.toBe(firstController.getStages()[0]!.scopeId);
  expect(filePayloadSource(secondController.project(secondProjection.messages))?.content).toContain("OTHER_EXACT_SOURCE");
  expect(f.invoke).not.toHaveBeenCalled();
});

function readCompactionEnvelope(messages: readonly ChatMessage[]) {
  for (const { content } of messages) {
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed.newSources)) return parsed;
    } catch { /* instructions are plain text */ }
  }
  throw new Error("compaction_envelope_missing");
}

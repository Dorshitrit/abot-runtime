import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createFilePayloadCompactionController } from "../request/execution-file-payload/compaction.js";
import { buildFilePayloadInput } from "../request/execution-file-payload/context.js";
import { filePayloadEvidence, filePayloadFixture, filePayloadInput, filePayloadSource, fileWindowResult } from "./support/execution-file-payload-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const path = "nested/selected.txt";
const text = "\uFEFFשלום 🌿\r\n" + "abc\n".repeat(2190) + "end\r\n";
const prefix = "Report title\r\nBefore the selected range\r\n";
const suffix = "After the selected range\n";
const wrapped = prefix + text + suffix;

function observation(output: string, target = path, preview = text.slice(0, 1200), summary?: string) {
  const window = fileWindowResult("read", output);
  return {
    ...window, capabilityId: "inspect", references: [{ kind: "tool_target", target }],
    adapterResult: {
      kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "inspect", content: output, ...(summary ? { summary } : {}), producedNewInformation: true,
        data: { eventMeta: { outputPreview: preview, observed: true } } },
    },
  } as const;
}

function inputFor(result: ReturnType<typeof observation>) {
  return filePayloadInput([result], { preparedPayload: {
    authoringContract: "execution_file_v1", context: { path, mode: "range", sourceText: text },
  } });
}

test("the current range is authoritative once, preserving the receipt envelope, prefix, suffix and source identity", async () => {
  const f = await filePayloadFixture();
  const original = observation(wrapped);
  const bytes = JSON.stringify(original);
  const projection = buildFilePayloadInput(f.request, inputFor(original));
  const [shown] = filePayloadEvidence(projection.messages).settledCapabilityResults;
  expect(shown).not.toHaveProperty("summary");
  expect(shown.adapterResult.result.data.eventMeta).toEqual({ observed: true });
  expect(shown.adapterResult.result.content).toEqual(prefix + "[exact text in execution_file_source_v1.sourceText]" + suffix);
  expect(JSON.parse(filePayloadSource(projection.messages)!.content)).toMatchObject({
    path, sourceText: text, selectedRangeContentVersion: hash(text), coverage: "complete_selected_range",
  });
  expect(projection.resultSourceOverrides).toEqual([{
    sourceRef: "payload-result:read", content: bytes, sourceFingerprint: hash(bytes),
  }]);
  expect(JSON.stringify(original)).toBe(bytes);
});

test.each([
  ["partial", observation(text.slice(0, -1))],
  ["different line endings", observation(wrapped.replaceAll("\r\n", "\n"))],
  ["ambiguous", observation(wrapped + text)],
  ["other target", observation(wrapped, "other/selected.txt")],
])("retains %s evidence and never substitutes it for the selected range", async (_, original) => {
  const f = await filePayloadFixture();
  const { messages } = buildFilePayloadInput(f.request, inputFor(original));
  expect(filePayloadEvidence(messages).settledCapabilityResults[0].adapterResult.result.content)
    .toEqual(original.adapterResult.result.content);
  expect(JSON.parse(filePayloadSource(messages)!.content).sourceText).toBe(text);
});

test("a supplementary summary and a partially represented preview survive an exact range match", async () => {
  const f = await filePayloadFixture();
  const preview = text + "additional information";
  const result = observation(wrapped, path, preview, "Independent observation.");
  const projection = buildFilePayloadInput(f.request, inputFor(result));
  const [shown] = filePayloadEvidence(projection.messages).settledCapabilityResults;
  expect(shown).not.toHaveProperty("content");
  expect(shown.adapterResult.result.summary).toBe("Independent observation.");
  expect(shown.adapterResult.result.data.eventMeta.outputPreview).toBe(preview);
  expect(projection.resultSourceOverrides.map(s => s.content)).toEqual([JSON.stringify(result)]);
});

test("a canonical body with an independent preview requires no additional compaction source", async () => {
  const f = await filePayloadFixture();
  const result = observation("Independent result.", path, "An unrelated preview.");
  const bytes = JSON.stringify(result);
  const projection = buildFilePayloadInput(f.request, inputFor(result));
  const [shown] = filePayloadEvidence(projection.messages).settledCapabilityResults;
  expect(shown).not.toHaveProperty("summary");
  expect(shown).toEqual(result);
  expect(projection.resultSourceOverrides).toEqual([]);
  expect(JSON.stringify(result)).toBe(bytes);
});

const otherOutput = "Observation 🌿 with unrelated context.\r\n".repeat(24) + "end\n";
const otherObservation = observation(otherOutput, "other/evidence.txt", otherOutput.slice(0, 200));

test("the writer gets the original output including its final newline exactly once", async () => {
  const f = await filePayloadFixture();
  const bytes = JSON.stringify(otherObservation);
  const projection = buildFilePayloadInput(f.request, inputFor(otherObservation));
  const [shown] = filePayloadEvidence(projection.messages).settledCapabilityResults;
  expect(shown.adapterResult.result.content).toBe(otherOutput);
  expect(shown.adapterResult.result.data.eventMeta).toEqual({ observed: true });
  expect(shown).not.toHaveProperty("content");
  expect(shown).not.toHaveProperty("summary");
  expect(shown.adapterResult.result).not.toHaveProperty("summary");
  expect(projection.resultSourceOverrides).toEqual([{
    sourceRef: "payload-result:read", content: bytes, sourceFingerprint: hash(bytes),
  }]);
});

test("a linked range retains the adapter's own summary", async () => {
  const f = await filePayloadFixture();
  const original = observation(wrapped, path, undefined, "The selection contains a title.");
  const projection = buildFilePayloadInput(f.request, inputFor(original));
  const [shown] = filePayloadEvidence(projection.messages).settledCapabilityResults;
  expect(shown.adapterResult.result.content).toBe(prefix + "[exact text in execution_file_source_v1.sourceText]" + suffix);
  expect(shown.adapterResult.result.summary).toBe("The selection contains a title.");
});

const supplementalSummary = "Independent finding.";
test.each([
  { label: "linked range", original: observation(wrapped), expected: undefined },
  { label: "represented preview", original: otherObservation, expected: undefined },
  { label: "supplemental summary", original: observation(otherOutput, "other/evidence.txt", otherOutput.slice(0, 200), supplementalSummary), expected: supplementalSummary },
])("file compaction and replay keep the original observation bytes and never compact the selected range ($label)", async ({ original, expected }) => {
  const f = await filePayloadFixture();
  const bytes = JSON.stringify(original);
  const input = inputFor(original);
  const projection = buildFilePayloadInput(f.request, input);
  const source = filePayloadSource(projection.messages);
  if (expected !== undefined) {
    const [shown] = filePayloadEvidence(projection.messages).settledCapabilityResults;
    expect(shown.adapterResult.result.summary).toBe(expected);
  }
  f.invoke.mockImplementation(async request => {
    expect(request.modelStep).toBe("context.compact");
    const messages = request.messages as readonly ChatMessage[];
    const content = messages.find(m => m.content.includes('"newSources"'))!.content;
    const envelope = JSON.parse(content);
    expect(JSON.parse(envelope.newSources[0].content).adapterResult.result.content).toBe(original.adapterResult.result.content);
    return { text: JSON.stringify({
      sourceDigests: semanticCompactionReplacementSlots(envelope, () => "PREVIOUS_OBSERVATION"),
      continuation: { completed: [], currentState: "Editing.", findings: [], evidenceRefs: [],
        artifacts: [], decisions: [], failedApproaches: [], openWork: [], blockers: [], nextStep: "Author the change." },
    }), meta: {} };
  });
  const active = createFilePayloadCompactionController(f.request, input, projection);
  const attempt = await active.getStages()[0]!.prepare(projection.messages);
  if (attempt.kind !== "prepared") throw new Error("missing_checkpoint");
  await attempt.preparation.commit();
  const snapshot = captureRequestContextCompaction(f.request.contextCompactionStore!);
  expect(snapshot.sources).toEqual(projection.resultSourceOverrides);
  expect(snapshot.sources).toEqual([{ sourceRef: "payload-result:read", content: bytes, sourceFingerprint: hash(bytes) }]);
  const restored = restoreRequestContextCompaction(JSON.parse(JSON.stringify(snapshot)));
  const resumed = deriveTestRequestExecutionScope(f.request, { contextCompactionStore: restored });
  const next = buildFilePayloadInput(resumed, input);
  const replay = createFilePayloadCompactionController(resumed, input, next).project(next.messages);
  for (const messages of [attempt.preparation.messages, replay]) {
    expect(filePayloadSource(messages)).toEqual(source);
    const evidence = filePayloadEvidence(messages);
    expect(evidence.settledCapabilityResults).toEqual([]);
    expect(evidence.semanticCheckpoint.coveredSources).toMatchObject([{
      sourceRef: "payload-result:read", sourceFingerprint: hash(bytes), digest: "PREVIOUS_OBSERVATION",
    }]);
    const { coveredResults } = evidence.semanticCheckpoint;
    expect(coveredResults).toMatchObject([{ executionId: "read", sourceFingerprint: hash(bytes) }]);
    expect(coveredResults[0]).not.toHaveProperty("adapterResult");
    expect(coveredResults[0].summary).toBe(expected);
    expect(JSON.stringify(coveredResults)).not.toContain("Observation 🌿");
    expect(JSON.stringify(evidence)).not.toContain("execution_file_source_v1.sourceText");
  }
});

import { executionFileScopeFixture } from "./support/execution-file-handoff-fixture.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResult } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { decision, messages, capsules } from "./support/filesystem-scope-integration-fixture.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";
import { compactContinuation, readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const targetPath = "LUNA/index.html";
const otherPath = "LUNA/other.html";
const original = "FIRST_WINDOW\nSECOND_WINDOW\n";
const replacement = "REPLACED_FIRST_WINDOW\n";

function readLine(line: number) {
  return decision({
    action: "invoke_capability", capabilityId: "read_text",
    ...(line === 1 ? { workingDirectory: "." } : {}),
    selectionControls: { path: targetPath, start_line: line, end_line: line },
  });
}

function nativeResults(input: readonly ChatMessage[]): RequestToolResult[] {
  return input.filter(message => message.role === "tool")
    .map(message => (JSON.parse(message.content) as { result: RequestToolResult }).result);
}

function readRange(text: unknown) {
  const value = typeof text === "string" && /^range_ref: (\S+)$/mu.exec(text)?.[1];
  if (!value) throw new Error("missing range in the original tool text");
  return value;
}

test.each(["execution.decision", "execution.file_payload.raw"] as const)(
  "the writer retrieves omitted names after %s compaction and writes once without another external read", async foldAt => {
    const f = await executionFileScopeFixture(32_000, ["read_text", "create_text"]);
    const names = Array.from({ length: 12 }, (_, index) => `Person-${index + 1}`);
    const root = f.config.paths.agentWorkDir;
    const compact = {
      step: "context.compact" as const,
      output: (input: Parameters<typeof messages>[0]) => JSON.stringify({
        sourceDigests: semanticCompactionReplacementSlots(readCompactionEnvelope(messages(input)), () => "Twelve participants."),
        continuation: compactContinuation({ nextStep: "Write all names." }),
      }),
    };
    const script = f.script([
      { step: "execution.decision", output: decision({ action: "search_tools", query: "read create text" }) },
      { step: "execution.decision", output: decision({ action: "invoke_capability", capabilityId: "read_text",
        workingDirectory: ".", selectionControls: { path: "source.txt", start_line: 1, end_line: 12 } }) },
      ...(foldAt === "execution.decision" ? [compact] : []),
      { step: "execution.decision", output: decision({ action: "invoke_capability", capabilityId: "create_text",
        operationObjective: "List all participants.", selectionControls: { path: "names.txt" } }) },
      ...(foldAt === "execution.file_payload.raw" ? [compact] : []),
      { step: "execution.file_payload.raw", output: input => {
        expect(JSON.stringify(messages(input))).not.toContain("Person-");
        return filePayloadOutput(messages(input), JSON.stringify({ action: "search_result_text", query: "Person-" }), "lookup");
      } },
      { step: "execution.file_payload.raw", output: input => {
        const result = capsules(input, "runtime_writer_lookup_v1")[0]!.result as { matches: { resultRef: string; field: string }[] };
        const { resultRef, field } = result.matches[0]!;
        return filePayloadOutput(messages(input), JSON.stringify({
          action: "read_result_lines", resultRef, field, startLine: 0, endLine: 49,
        }), "lookup");
      } },
      { step: "execution.file_payload.raw", output: input => {
        const result = capsules(input, "runtime_writer_lookup_v1").at(-1)!.result as { text: string };
        const recovered = result.text.match(/Person-\d+/g);
        expect(recovered).toEqual(names);
        return recovered!.join("\n");
      } },
      { step: "execution.decision", output: input => {
        expect(capsules(input, "runtime_writer_lookup_v1")).toEqual([]);
        expect(nativeResults(messages(input)).map(row => row.capabilityId))
          .toEqual(foldAt === "execution.decision" ? ["create_text"] : ["read_text", "create_text"]);
        return decision({ action: "respond" });
      } },
      { step: "execution.response", output: "Done." },
    ]);
    const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async input => {
      const wire = input.messages as ChatMessage[];
      const hasRead = input.modelStep === foldAt && (foldAt === "execution.decision"
        ? nativeResults(wire).some(row => row.capabilityId === "read_text")
        : wire.some(message => message.content.startsWith("Canonical runtime context:") && message.content.includes("Person-1")));
      return { inputTokens: hasRead ? 32_000 : 1000, profileId: "scripted", provider: "openai",
        model: "scripted", contextWindowTokens: 32_000, source: "provider_input_token_count" };
    };
    try {
      await writeFile(join(root, "source.txt"), names.join("\n"));
      await f.run({ ...script.model, countInputTokens });
      for (const step of script.invoke.mock.settledResults) {
        if (step.type === "rejected") throw step.value;
      }
      script.assertComplete();
      expect(await readFile(join(root, "names.txt"), "utf8")).toBe(names.join("\n"));
    } finally {
      await f.close();
    }
  },
);

test("EA can search the creation receipt for an edit range after compaction without replaying the draft", async () => {
  const f = await executionFileScopeFixture(32_000, ["create_text", "edit_text"]);
  const draft = "DRAFT_ONLY_MARKER\n" + "content\n".repeat(500);
  const path = "draft.md";
  let issued: string | undefined;
  const script = f.script([
    { step: "execution.decision", output: decision({ action: "search_tools", query: "create edit text" }) },
    { step: "execution.decision", output: decision({ action: "invoke_capability", capabilityId: "create_text",
      workingDirectory: ".", operationObjective: "Write the draft.", selectionControls: { path } }) },
    { step: "execution.file_payload.raw", output: draft },
    { step: "context.compact", output: input => JSON.stringify({
      sourceDigests: semanticCompactionReplacementSlots(readCompactionEnvelope(messages(input)), () => "Draft created."),
      continuation: compactContinuation({ nextStep: "Revise the draft." }),
    }) },
    { step: "execution.decision", output: input => {
      expect(JSON.stringify(messages(input))).not.toContain("DRAFT_ONLY_MARKER");
      expect(capsules(input, "runtime_operation_input_references_v1")).toHaveLength(0);
      expect(JSON.stringify(messages(input))).not.toContain(issued);
      expect(capsules(input, "runtime_retained_result_ranges_v1")).toHaveLength(1);
      return decision({ action: "search_result_text", query: "range_ref" });
    } },
    { step: "execution.decision", output: input => {
      const [found] = capsules(input, "runtime_retained_result_lookup_v1");
      expect(found?.status).toBe("searched");
      const matches = found?.matches as { text: string }[];
      const range_ref = readRange(matches[0]?.text);
      expect(range_ref).toBe(issued);
      return decision({ action: "invoke_capability", capabilityId: "edit_text",
        operationObjective: "Replace the draft.", selectionControls: { path, range_ref } });
    } },
    { step: "execution.file_payload.raw", output: input => {
      expect(capsules(input, "execution_file_source_v1")).toMatchObject([{ path, mode: "range", sourceText: draft }]);
      expect(JSON.stringify(messages(input)).split("DRAFT_ONLY_MARKER")).toHaveLength(2);
      return replacement;
    } },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: "Done." },
  ]);
  const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async input => {
    const creation = input.modelStep === "execution.decision"
      ? nativeResults(input.messages as ChatMessage[]).find(row => row.capabilityId === "create_text") : undefined;
    if (creation?.adapterResult?.kind === "registered_tool_execution_result_v1") {
      const ref = creation.adapterResult.result.data?.range_ref;
      if (typeof ref !== "string") throw new Error("missing creation reference");
      issued = ref;
    }
    return { inputTokens: creation ? 32_000 : 1000, profileId: "scripted", provider: "openai",
      model: "scripted", contextWindowTokens: 32_000, source: "provider_input_token_count" };
  };
  try {
    await f.run({ ...script.model, countInputTokens });
    script.assertComplete();
    expect(issued).toMatch(/^range:/);
    expect(await readFile(join(f.config.paths.agentWorkDir, path), "utf8")).toBe(replacement);
  } finally {
    await f.close();
  }
});

test.each(["matching", "changed", "other_path"] as const)(
  "EA can read a selected receipt after two compactions and the plugin still checks the range binding (%s)", async binding => {
    const f = await executionFileScopeFixture(32_000, ["read_text", "edit_text"]);
    const root = f.config.paths.agentWorkDir;
    const issued = new Map<string, string>();
    const folds: string[][] = [];
    let decisionCount = 0;
    let authors = 0;
    let editOutcome: string | undefined;
    const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input => {
      const supplied = messages(input);
      if (input.modelStep === "context.compact") {
        const envelope = readCompactionEnvelope(supplied);
        expect(envelope).not.toHaveProperty("previousSourceDigests");
        expect(envelope.newSources?.[0]?.sourceKey).toBe(`source_${folds.flat().length}`);
        if (folds.length) expect(envelope.previousContinuation?.currentState).toBe("Two lines are being checked.");
        folds.push(envelope.newSources!.map(source => source.sourceRef));
        return { text: JSON.stringify({
          sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Observed a selected line."),
          continuation: compactContinuation({ currentState: "Two lines are being checked.", nextStep: "Apply the requested edit." }),
        }), meta: {} };
      }
      if (input.modelStep === "execution.file_payload.raw") {
        authors++;
        expect(capsules(input, "execution_file_source_v1")).toMatchObject([{ path: targetPath, mode: "range", sourceText: "FIRST_WINDOW\n" }]);
        return { text: replacement, meta: {} };
      }
      if (input.modelStep === "execution.response") return { text: "Done.", meta: {} };
      if (input.modelStep !== "execution.decision") throw new Error(`unexpected model step ${input.modelStep}`);
      decisionCount++;
      if (decisionCount === 1) return { text: decision({ action: "search_tools", query: "read edit text" }), meta: {} };
      if (decisionCount < 4) return { text: readLine(decisionCount - 1), meta: {} };
      if (decisionCount === 4) {
        expect(nativeResults(supplied)).toEqual([]);
        expect(capsules(input, "runtime_semantic_compaction_checkpoint_v2")).toHaveLength(1);
        expect(JSON.stringify(supplied)).not.toContain("FIRST_WINDOW");
        expect(JSON.stringify(supplied)).not.toContain("SECOND_WINDOW");
        expect(capsules(input, "runtime_operation_input_references_v1")).toHaveLength(0);
        for (const value of issued.values()) expect(JSON.stringify(supplied)).not.toContain(value);
        const [manifest] = capsules(input, "runtime_retained_result_ranges_v1");
        const sources = manifest?.sources as { sourceId: string; resultRef: string }[];
        expect(sources).toHaveLength(2);
        const first = sources.find(source => source.sourceId === "#1");
        if (!first) throw new Error("missing first retained tool result");
        return { text: decision({ action: "read_result_lines", field: "content",
          resultRef: first.resultRef, startLine: 0, endLine: 3 }), meta: {} };
      }
      if (decisionCount === 5) {
        const [found] = capsules(input, "runtime_retained_result_lookup_v1");
        expect(found?.status).toBe("read");
        const range_ref = readRange(found?.text);
        expect(range_ref).toBe([...issued.values()][0]);
        expect(range_ref).not.toBe([...issued.values()][1]);
        if (binding === "changed") await writeFile(join(root, targetPath), "EXTERNAL CHANGE\n");
        return { text: decision({
          action: "invoke_capability", capabilityId: "edit_text", operationObjective: "Replace only the first observed line.",
          selectionControls: { path: binding === "other_path" ? otherPath : targetPath, range_ref },
        }), meta: {} };
      }
      const edit = nativeResults(supplied).find(row => row.capabilityId === "edit_text");
      editOutcome = edit?.outcome;
      if (binding !== "matching") {
        expect(edit).toMatchObject({ adapterResult: {
          kind: "runtime_capability_rejection_v1", stage: "before_external_execution",
          code: binding === "changed" ? "filesystem_target_changed" : "source_invalid",
        } });
      }
      return { text: decision({ action: "respond" }), meta: {} };
    });
    const countInputTokens: NonNullable<ModelGatewayClient["countInputTokens"]> = async input => {
      const reads = input.modelStep === "execution.decision"
        ? nativeResults(input.messages as readonly ChatMessage[]).filter(row => row.capabilityId === "read_text") : [];
      for (const row of reads) {
        expect(row.outcome).toBe("succeeded");
        const value = row.adapterResult?.kind === "registered_tool_execution_result_v1" ? row.adapterResult.result.data?.range_ref : undefined;
        if (typeof value !== "string") throw new Error("registered read did not issue a range");
        issued.set(row.executionId, value);
      }
      return { inputTokens: reads.length ? 32_000 : 1000, profileId: "scripted", provider: "openai",
        model: "scripted", contextWindowTokens: 32_000, source: "provider_input_token_count" };
    };
    try {
      await mkdir(join(root, "LUNA"));
      await writeFile(join(root, targetPath), original);
      await writeFile(join(root, otherPath), original);
      await f.run({ invoke, invokeRaw: vi.fn(), countInputTokens });
      expect(f.events.filter(event => event.type === "failed")).toEqual([]);
      expect(folds).toEqual([...issued.keys()].map(id => [`tool-result:${id}`]));
      expect(issued.size).toBe(2);
      expect(decisionCount).toBe(6);
      expect(authors).toBe(binding === "matching" ? 1 : 0);
      expect(editOutcome).toBe(binding === "matching" ? "succeeded" : "failed");
      const expected = { matching: replacement + "SECOND_WINDOW\n", changed: "EXTERNAL CHANGE\n", other_path: original };
      expect(await readFile(join(root, targetPath), "utf8")).toBe(expected[binding]);
      expect(await readFile(join(root, otherPath), "utf8")).toBe(original);
    } finally {
      await f.close();
    }
  },
);

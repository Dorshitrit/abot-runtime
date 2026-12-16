import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResult } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { OperationInputResultReference } from "../orchestration/capability-adapters/result.js";
import type { ModelGatewayClient } from "../ports.js";
import { decision, filesystemScopeFixture, messages, capsules } from "./support/filesystem-scope-integration-fixture.js";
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

type CompactedRangeOrigin = {
  executionId: string;
  capabilityId: string;
  controls: { path: string; start_line?: number; end_line?: number };
  references: readonly OperationInputResultReference[];
};

function projectedRange(reads: readonly CompactedRangeOrigin[], line: number) {
  const entry = reads.find(row => row.capabilityId === "read_text" && row.controls.path === targetPath &&
    row.controls.start_line === line && row.controls.end_line === line);
  if (!entry) throw new Error(`missing settled read for line ${line}`);
  const reference = entry.references.find(ref =>
    ref.kind === "operation_input" && ref.consumerOperationId === "edit_text" && ref.inputParam === "range_ref");
  if (!reference) throw new Error(`missing range issued by ${entry.executionId}`);
  return { executionId: entry.executionId, value: reference.value };
}

test("a compacted creation supplies a reference without its body until the author edits that file", async () => {
  const f = await filesystemScopeFixture("execution-agent-v1", 32_000, ["filesystem-ea.create_text", "filesystem-ea.edit_text"]);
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
      const [capsule] = capsules(input, "runtime_operation_input_references_v1");
      const [origin] = capsule!.operationInputReferences as CompactedRangeOrigin[];
      expect(origin).toMatchObject({ capabilityId: "create_text", controls: { path } });
      const range_ref = origin!.references.find(row => row.consumerOperationId === "edit_text")?.value;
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
  "a compacted filesystem range remains selectable and the plugin checks its binding (%s)", async binding => {
    const f = await filesystemScopeFixture("execution-agent-v1", 32_000, ["filesystem-ea.read_text", "filesystem-ea.edit_text"]);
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
        expect(envelope.previousSourceDigests?.map(row => row.sourceRef) ?? []).toEqual(folds.flat());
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
        const capsule = capsules(input, "runtime_operation_input_references_v1")[0];
        const reads = capsule?.operationInputReferences as CompactedRangeOrigin[] | undefined;
        expect(reads, "The EA decision must retain both plugin-issued references after two folds").toBeDefined();
        expect(reads).toHaveLength(2);
        const first = projectedRange(reads!, 1);
        const second = projectedRange(reads!, 2);
        expect(first.value).toBe(issued.get(first.executionId));
        expect(second.value).toBe(issued.get(second.executionId));
        expect(first.value).not.toBe(second.value);
        if (binding === "changed") await writeFile(join(root, targetPath), "EXTERNAL CHANGE\n");
        return { text: decision({
          action: "invoke_capability", capabilityId: "edit_text", operationObjective: "Replace only the first observed line.",
          selectionControls: { path: binding === "other_path" ? otherPath : targetPath, range_ref: first.value },
        }), meta: {} };
      }
      const edit = nativeResults(supplied).find(row => row.capabilityId === "edit_text");
      editOutcome = edit?.outcome;
      if (binding !== "matching") {
        expect(edit).toMatchObject({ observedEffect: "none", adapterResult: {
          kind: "runtime_capability_rejection_v1", stage: "before_external_execution",
          code: binding === "changed" ? "filesystem_target_changed" : "ea_range_invalid",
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
      expect(decisionCount).toBe(5);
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

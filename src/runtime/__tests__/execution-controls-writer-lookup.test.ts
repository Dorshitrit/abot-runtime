import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { projectAnthropicFormat } from "../../model-gateway/structured-output/anthropic-format.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { refineExecutionCapabilityInvocations } from "../steps/execution-agent/refinement.js";
import { resultRefFor } from "../steps/execution-agent/result-range-source.js";
import {
  activeEvidenceCall, controlsReply, createControlsEvidenceFixture, evidenceDescriptor, runtimeCapsule,
} from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation, readCompactionEnvelope } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

const slot = "invocation_1";
const search = { action: "search_result_text", slot, query: ["keyword"] };
const exactLine = "  מחיר = 42 💡  \r\n";
const firstBody = "keyword primary\r\nseparator\r\n" + exactLine + "PRIVATE_TAIL";
const sibling = "keyword sibling";
const outside = "keyword outside the assignment";
const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
const read = (resultRef: string) => ({
  action: "read_result_lines", slot, resultRef, field: "content", startLine: 2, endLine: 2,
});
const batchReply = reply({ invocations: {
  invocation_1: { disposition: "execute", controls: { query: "A" } },
  invocation_2: { disposition: "execute", controls: { query: "B" } },
} });

function recordedCommand(index: number, length: number) {
  const prefix = `command-key=source-${index}\r\nsecond line\r\n`;
  return prefix + "x".repeat(length - prefix.length - 2) + "\r\n";
}

async function fixture(
  mode: "ea" | "controls" | "raw" | "mixed", commandLength?: number,
  field: "content" | "stdout" = mode === "controls" ? "stdout" : "content",
) {
  const abort = new AbortController();
  const f = await createControlsEvidenceFixture({ abortSignal: abort.signal });
  for (const [index, content] of [firstBody, sibling, outside].entries()) {
    const call = activeEvidenceCall(f.ledger.current());
    const target = `source-${index}`;
    const controlsJson = JSON.stringify({ path: target,
      ...(commandLength ? { command: recordedCommand(index, commandLength) } : {}) });
    const started = await f.commit({
      authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
      intent: "Inspect data.", controlsJson, ...(commandLength ? { actionFingerprint: hash(controlsJson) } : {}),
    });
    await f.commit({
      authority: "runtime", type: "settle_capability_execution", callId: call.callId,
      executionId: started.state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded",
      summary: "Read data.", references: [{ kind: "tool_target", target }],
      exactResult: {
        kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
        result: { tool: "example", ok: true, producedNewInformation: true,
          ...(field === "stdout" ? { content: "Collected.", stdout: content } : { content }) },
      },
    });
  }
  const head = f.ledger.current();
  const call = activeEvidenceCall(head);
  const store = f.request.contextCompactionStore!;
  const results = head.state.capabilityExecutions;
  const ids = results.map(row => row.executionId);
  const refs = results.map(row => resultRefFor(f.request.requestId, row));
  if (mode === "ea" || mode === "mixed") {
    const covered = mode === "ea" ? results : results.slice(0, 1);
    const sources = covered.map(row => buildExecutionCapabilityResultSource(head, row));
    store.registerSources(sources);
    store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: `role:supervisor:${call.callId}:continuation`,
      requestId: f.request.requestId, roleId: call.roleId, callId: call.callId, sourceRevision: head.revision,
      currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(f.request.prompt),
      contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
      sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Data inspected." })),
      continuation: compactContinuation(),
    });
  }
  if (mode === "controls") {
    const count = f.countInputTokens.getMockImplementation()!;
    f.countInputTokens.mockImplementation(async input => ({
      ...(await count(input))!,
      // Force compaction for the original evidence, not for a later excerpt of the same lines.
      inputTokens: input.modelStep === "capability.controls" &&
        JSON.stringify(runtimeCapsule(input.messages, "runtime_request_tool_results_v1"))?.includes("PRIVATE_TAIL")
        ? 32_000 : 1_000,
    }));
    f.invoke.mockImplementationOnce(async ({ modelStep, messages }) => {
      expect(modelStep).toBe("context.compact");
      const envelope = readCompactionEnvelope(messages as readonly ChatMessage[]);
      expect(envelope.newSources).toMatchObject([{ sourceRef: ids[0] }]);
      expect(JSON.stringify(envelope)).not.toContain(outside);
      return {
        text: JSON.stringify({
          continuation: compactContinuation({ evidenceRefs: [ids[0]!] }),
          sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Data inspected."),
        }),
        meta: {},
      };
    });
  }
  const refine = (selections: string[][] = [[ids[0]!]]) => refineExecutionCapabilityInvocations(f.request, {
    head, call, capabilities: [evidenceDescriptor], eligibleSessionArtifactPaths: [],
    steeringSnapshot: f.steering.snapshot(),
    invocations: selections.map((controlsEvidenceExecutionIds, index) => ({
      capabilityId: evidenceDescriptor.capabilityId, operationObjective: "Use the observed data.",
      selectionControls: { path: `out-${index}` }, controlsEvidenceExecutionIds,
    })),
  });
  return { ...f, head, store, ids, refs, refine, field, abort };
}

function latestLookup(messages: unknown) {
  const rows = (messages as readonly ChatMessage[]).filter(message =>
    message.role === "user" && message.content.includes('"runtime_writer_lookup_v1"'));
  return runtimeCapsule(rows.slice(-1), "runtime_writer_lookup_v1");
}

function acceptedActions(messages: unknown) {
  type Row = { acceptedAction: {
    executionId: string;
    controls: Record<string, unknown>;
    controlTextRefs?: { name: string; resultRef: string; field: string; lineCount: number }[];
  } };
  const view = runtimeCapsule(messages, "runtime_request_tool_results_v1") as {
    results: Row[]; semanticCheckpoint?: { coveredResults: Row[] };
  };
  return [...view.results, ...(view.semanticCheckpoint?.coveredResults ?? [])].map(row => row.acceptedAction);
}

test.each(["ea", "controls"] as const)(
  "%s compaction lets Controls search and read the selected action's original command",
  async mode => {
    const f = await fixture(mode, 4097);
    let ref: string;
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      const actions = acceptedActions(messages);
      expect(actions).toHaveLength(1);
      expect(actions[0]!.executionId).toBe(f.ids[0]);
      expect(actions[0]!.controls).toEqual({ path: "source-0" });
      expect(actions[0]!.controlTextRefs).toEqual([
        { name: "command", resultRef: expect.any(String), field: "content", lineCount: 3 },
      ]);
      ref = actions[0]!.controlTextRefs![0]!.resultRef;
      expect(ref).not.toBe(f.refs[0]);
      expect(JSON.stringify(messages)).not.toContain("command-key=");
      return reply({ ...search, query: ["command-key="] });
    });
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      expect(latestLookup(messages)).toMatchObject({ slot, result: {
        status: "searched", matches: [{ resultRef: ref, field: "content",
          lines: [{ line: 0, text: "command-key=source-0" }] }],
      } });
      expect(JSON.stringify(messages)).not.toContain("command-key=source-1");
      return reply({ ...read(ref), startLine: 0, endLine: 2 });
    });
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      expect(latestLookup(messages)).toMatchObject({ slot, result: {
        status: "read", resultRef: ref, field: "content", text: recordedCommand(0, 4097), truncated: false,
      } });
      return controlsReply({ query: "accepted" });
    });
    const result = await f.refine();
    expect(result.invocations[0]!.controls).toEqual({ path: "out-0", query: "accepted" });
    expect(f.invoke).toHaveBeenCalledTimes(mode === "ea" ? 3 : 4);
    expect(JSON.parse(f.ledger.current().state.capabilityExecutions[0]!.controlsJson).command).toBe(recordedCommand(0, 4097));
    expect(f.ledger.current()).toEqual(f.head);
  },
);

test("a command reference from a sibling slot does not grant read access", async () => {
  const f = await fixture("ea", 4097);
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const [first, second] = acceptedActions(messages);
    const siblingRef = second!.controlTextRefs![0]!.resultRef;
    expect(siblingRef).not.toBe(first!.controlTextRefs![0]!.resultRef);
    return reply({ ...read(siblingRef), startLine: 0, endLine: 0 });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(latestLookup(messages)).toMatchObject({ slot, result: { status: "unavailable" } });
    expect(JSON.stringify(messages)).not.toContain("command-key=source-1");
    return batchReply;
  });
  await f.refine([[f.ids[0]!], [f.ids[1]!]]);
  expect(f.invoke).toHaveBeenCalledTimes(2);
});

test.each([["raw", 4097], ["ea", 4096], ["controls", 4096]] as const)(
  "%s evidence keeps the complete %i-character command when no reference is required", async (mode, length) => {
    const f = await fixture(mode, length);
    await f.refine();
    const [action] = acceptedActions(f.invoke.mock.calls.at(-1)![0].messages);
    expect(action!.controls).toEqual({ path: "source-0", command: recordedCommand(0, length) });
    expect(action).not.toHaveProperty("controlTextRefs");
    if (mode === "raw") expect(JSON.stringify(f.invoke.mock.calls[0]![0].format)).not.toContain("search_result_text");
  },
);

test.each(["ea", "controls"] as const)(
  "Controls can recover exact selected bytes after %s compaction without replaying a capability",
  async mode => {
    const f = await fixture(mode);
    const ref = f.refs[0]!;
    f.invoke.mockImplementationOnce(async ({ format, messages }) => {
      expect(JSON.stringify(format)).toContain("search_result_text");
      expect(JSON.stringify(format)).toContain("read_result_lines");
      expect(JSON.stringify(messages)).toContain("Data inspected.");
      expect(JSON.stringify(messages)).not.toContain("keyword primary");
      return reply(search);
    });
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      const lookup = latestLookup(messages);
      expect(lookup).toMatchObject({
        slot, authority: "passive_reference_only", selection: { query: search.query }, remainingLookups: 5,
        result: { status: "searched", matches: [{ resultRef: ref, field: f.field,
          lines: [{ line: 0, text: "keyword primary" }] }] },
      });
      expect(JSON.stringify(messages)).not.toContain("מחיר");
      return reply({ ...read(ref), field: f.field });
    });
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      const lookup = latestLookup(messages);
      expect(lookup).toMatchObject({
        slot, remainingLookups: 4, selection: { resultRef: ref, startLine: 2, endLine: 2 },
        result: { status: "read", field: f.field, text: exactLine, truncated: false },
      });
      return controlsReply({ query: (lookup!.result as { text: string }).text });
    });
    await expect(f.refine()).resolves.toEqual({
      disposition: "execute", invocations: [{ capabilityId: evidenceDescriptor.capabilityId,
        selectionControls: { path: "out-0" }, controls: { path: "out-0", query: exactLine } }],
    });
    const calls = f.invoke.mock.calls.map(([input]) => input);
    expect(calls.map(({ modelStep }) => modelStep)).toEqual([
      ...(mode === "controls" ? ["context.compact"] : []), ...Array(3).fill("capability.controls"),
    ]);
    for (const input of calls.slice(-3)) {
      const wire = JSON.stringify(input.messages);
      for (const omitted of [outside, sibling, f.ids[2]!, f.refs[2]!, "PRIVATE_TAIL"]) {
        expect(wire).not.toContain(omitted);
      }
    }
    expect(f.ledger.current()).toEqual(f.head);
    const snapshot = captureRequestContextCompaction(f.store);
    expect(snapshot.checkpoints).toHaveLength(1);
    expect(JSON.stringify(snapshot)).not.toContain("runtime_writer_lookup_v1");
    await f.refine();
    const next = JSON.stringify(f.invoke.mock.calls.at(-1)![0].messages);
    expect(next).not.toContain("runtime_writer_lookup_v1");
    expect(next).not.toContain("מחיר");
  },
);

test.each([["ea", "stdout"], ["ea", "content"], ["controls", "stdout"]] as const)(
  "Controls can read the displayed %s source reference for %s and cannot repeat it by result reference",
  async (mode, field) => {
    const f = await fixture(mode, 4097, field);
    const lines = (ref: string) => reply({ ...read(ref), field, startLine: 0, endLine: 90 });
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      const view = runtimeCapsule(messages, "runtime_request_tool_results_v1") as {
        compactedSourceEvidence?: { sources: { sourceRef: string }[] };
        semanticCheckpoint?: { coveredSources: { sourceRef: string }[] };
      };
      const sources = view.compactedSourceEvidence?.sources ?? view.semanticCheckpoint!.coveredSources;
      expect(sources).toHaveLength(1);
      return lines(sources[0]!.sourceRef);
    });
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      expect(latestLookup(messages)).toMatchObject({ slot, remainingLookups: 5,
        result: { status: "read", resultRef: f.refs[0], field, text: firstBody } });
      return lines(f.refs[0]!);
    });
    f.invoke.mockResolvedValueOnce(controlsReply({ query: "done" }));
    await f.refine();
    const repair = f.invoke.mock.calls.at(-1)![0];
    expect(JSON.stringify(repair.messages)).toContain("refinement_lookup_invalid");
    expect(latestLookup(repair.messages)).toMatchObject({ remainingLookups: 5 });
    expect(f.ledger.current()).toEqual(f.head);
  },
);

test.each(["sibling result", "sibling source", "bare ID"] as const)("batch lookup rejects a %s read", async ref => {
  const f = await fixture("ea");
  f.invoke.mockResolvedValueOnce(reply(search));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(latestLookup(messages)).toMatchObject({ slot, result: { status: "searched", matches: [{ resultRef: f.refs[0] }] } });
    expect(JSON.stringify(messages)).not.toContain(sibling);
    const target = { "sibling result": f.refs[1]!, "sibling source": `tool-result:${f.ids[1]}`, "bare ID": f.ids[0]! }[ref];
    return reply({ ...read(target), startLine: 0, endLine: 0 });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(latestLookup(messages)).toMatchObject({ slot, result: { status: "unavailable" } });
    expect(JSON.stringify(messages)).not.toContain(sibling);
    return batchReply;
  });
  await expect(f.refine([[f.ids[0]!], [f.ids[1]!]])).resolves.toMatchObject({
    invocations: [{ controls: { path: "out-0", query: "A" } }, { controls: { path: "out-1", query: "B" } }],
  });
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(f.ledger.current()).toEqual(f.head);
});

test("a mixed batch offers lookup only for the slot whose selected evidence was compacted", async () => {
  const f = await fixture("mixed");
  const rawSearch = { ...search, slot: "invocation_2" };
  f.invoke.mockResolvedValueOnce(reply(rawSearch));
  f.invoke.mockResolvedValueOnce(batchReply);
  await f.refine([[f.ids[0]!], [f.ids[1]!]]);
  const { messages, format } = f.invoke.mock.calls[0]![0];
  expect(JSON.stringify(messages)).toContain(sibling);
  expect(JSON.stringify(messages)).not.toContain("keyword primary");
  if (typeof format !== "object" || format.type !== "json_schema") throw Error("Expected Controls schema");
  expect(validateJsonSchemaValue(format, { decision: search })).toBeUndefined();
  expect(validateJsonSchemaValue(format, { decision: rawSearch })).toBeDefined();
  expect(f.invoke.mock.calls[1]![0].structuredOutputRepair).toBe("json_schema_violation");
  expect(JSON.stringify(f.invoke.mock.calls[1]![0].messages)).not.toContain("runtime_writer_lookup_v1");
});

test("locally compacting a fresh slot preserves both lookup offers and the EA source through repair", async () => {
  const f = await fixture("mixed");
  const otherSearch = { ...search, slot: "invocation_2" };
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => ({
    ...(await count(input))!,
    inputTokens: input.modelStep === "capability.controls" && JSON.stringify(input.messages).includes(sibling)
      ? 32_000 : 1_000,
  }));
  f.invoke.mockImplementationOnce(async ({ modelStep, messages }) => {
    expect(modelStep).toBe("context.compact");
    const envelope = readCompactionEnvelope(messages as readonly ChatMessage[]);
    expect(envelope.newSources).toMatchObject([{ sourceRef: f.ids[1] }]);
    expect(JSON.stringify(envelope)).toContain(sibling);
    expect(JSON.stringify(envelope)).not.toContain("keyword primary");
    return { text: JSON.stringify({
      continuation: compactContinuation({ evidenceRefs: [f.ids[1]!] }),
      sourceDigests: semanticCompactionReplacementSlots(envelope, () => "Sibling inspected."),
    }), meta: {} };
  });
  f.invoke.mockResolvedValueOnce(reply({ ...search, slot: "invocation_3" }));
  f.invoke.mockResolvedValueOnce(reply(search));
  f.invoke.mockResolvedValueOnce(batchReply);
  await expect(f.refine([[f.ids[0]!], [f.ids[1]!]])).resolves.toMatchObject({ disposition: "execute" });
  const calls = f.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(input => input.modelStep)).toEqual([
    "context.compact", "capability.controls", "capability.controls", "capability.controls",
  ]);
  expect(calls[2]!.structuredOutputRepair).toBe("json_schema_violation");
  const offers = calls.slice(1, 3).map(({ messages, format }) => {
    if (typeof format !== "object" || format.type !== "json_schema") throw Error("Expected Controls schema");
    const wire = JSON.stringify(messages);
    expect(wire).toContain("Data inspected.");
    expect(wire).toContain("Sibling inspected.");
    for (const omitted of [sibling, "keyword primary", outside]) expect(wire).not.toContain(omitted);
    expect(validateJsonSchemaValue(format, { decision: read(f.refs[0]!) })).toBeUndefined();
    const otherRead = { ...read(f.refs[1]!), slot: otherSearch.slot, startLine: 0, endLine: 0 };
    expect(validateJsonSchemaValue(format, { decision: otherRead })).toBeUndefined();
    return [search, otherSearch].filter(decision => !validateJsonSchemaValue(format, { decision }))
      .map(decision => decision.slot);
  });
  expect(offers).toEqual([[slot, otherSearch.slot], [slot, otherSearch.slot]]);
  expect(latestLookup(calls[3]!.messages)).toMatchObject({
    slot, result: { status: "searched", matches: [{ resultRef: f.refs[0], lines: [{ text: "keyword primary" }] }] },
  });
  expect(f.ledger.current()).toEqual(f.head);
});

test("a lookup never authorizes changing the already selected path", async () => {
  const f = await fixture("ea");
  f.invoke.mockResolvedValueOnce(reply(search));
  f.invoke.mockResolvedValueOnce(controlsReply({ query: "ignored", path: "different" }));
  f.invoke.mockResolvedValueOnce(controlsReply({ query: "repaired" }));
  const outcome = await f.refine();
  expect(outcome.invocations[0]!.controls).toEqual({ path: "out-0", query: "repaired" });
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(f.invoke.mock.calls[2]![0].structuredOutputRepair).toBe("json_schema_violation");
  expect(latestLookup(f.invoke.mock.calls[2]![0].messages)).toMatchObject({ slot, remainingLookups: 5 });
  expect(f.ledger.current()).toEqual(f.head);
});

test("a lookup offer yields to the original controls when only the base input fits", async () => {
  const f = await fixture("ea");
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => ({
    ...(await count(input))!, inputTokens: JSON.stringify(input.messages).includes("runtime_controls_lookup_v1") ? 50_000 : 1000,
  }));
  f.invoke.mockResolvedValueOnce(controlsReply({ query: "ready" }));
  await f.refine();
  expect(f.invoke).toHaveBeenCalledOnce();
  const input = f.invoke.mock.calls[0]![0];
  expect(JSON.stringify(input.format)).not.toContain("search_result_text");
  expect(JSON.stringify(input.messages)).not.toContain("runtime_controls_lookup_v1");
  expect(JSON.stringify(input.messages)).toContain("Data inspected.");
});

test.each(["fits", "oversized", "unmeasured", "error", "abort"])("Controls can narrow an oversized lookup (%s)", async mode => {
  const f = await fixture("ea");
  const fits = mode === "fits";
  const cancelled = new Error("cancel_while_counting_offer");
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => {
    const wire = JSON.stringify(input.messages);
    const offered = JSON.stringify(input.format).includes("search_result_text");
    const reducedOffer = offered && wire.includes("excerpt_exceeds_budget");
    if (reducedOffer && mode === "abort") f.abort.abort(cancelled);
    if (reducedOffer && mode === "error") throw Error("count unavailable");
    if (reducedOffer && mode === "unmeasured") return undefined;
    const tooLarge = wire.includes("keyword primary") || (!fits && reducedOffer) || (offered && wire.includes("מחיר"));
    return { ...(await count(input))!, inputTokens: tooLarge ? 50_000 : 1000 };
  });
  f.invoke.mockResolvedValueOnce(reply(search));
  f.invoke.mockImplementationOnce(async ({ messages, format }) => {
    expect(latestLookup(messages)).toMatchObject({ result: { status: "excerpt_exceeds_budget" } });
    expect(JSON.stringify(messages)).not.toContain("keyword primary");
    expect(!!runtimeCapsule(messages, "runtime_controls_lookup_v1")).toBe(fits);
    expect(JSON.stringify(format).includes("search_result_text")).toBe(fits);
    if (!fits) return controlsReply({ query: "ready" });
    const evidence = runtimeCapsule(messages, "runtime_request_tool_results_v1")!.compactedSourceEvidence;
    const source = (evidence as { sources: { sourceRef: string }[] }).sources[0]!;
    if (typeof format !== "object" || format.type !== "json_schema") throw Error("Expected Controls schema");
    expect(validateJsonSchemaValue(format, { decision: read(source.sourceRef) })).toBeUndefined();
    return reply(read(source.sourceRef));
  });
  f.invoke.mockImplementationOnce(async ({ messages, format }) => {
    expect(JSON.stringify(format)).not.toContain("search_result_text");
    const result = latestLookup(messages)!.result as { text: string };
    return controlsReply({ query: result.text });
  });
  if (mode === "abort") {
    await expect(f.refine()).rejects.toBe(cancelled);
    expect(f.invoke).toHaveBeenCalledOnce();
    return;
  }
  const outcome = await f.refine();
  expect(outcome.invocations[0]!.controls).toEqual({ path: "out-0", query: fits ? exactLine : "ready" });
  expect(f.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(Array(fits ? 3 : 2).fill("capability.controls"));
  expect(projectAnthropicFormat(f.invoke.mock.calls[0]![0].format)).toMatchObject({ transport: "tool", enforcement: { strict: true } });
  expect(f.ledger.current()).toEqual(f.head);
});

test.each([true, false])("a duplicated decision cannot alternate lookup and execution (lookup first %s)", async first => {
  const f = await fixture("ea");
  const values = [reply(search).text, controlsReply({ query: "discard" }).text];
  if (!first) values.reverse();
  f.invoke.mockResolvedValueOnce({ text: values[0]!.slice(0, -1) + "," + values[1]!.slice(1), meta: {} });
  f.invoke.mockResolvedValueOnce(controlsReply({ query: "accepted" }));
  const result = await f.refine();
  expect(result.invocations[0]!.controls.query).toBe("accepted");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.invoke.mock.calls[1]![0].messages)).not.toContain("runtime_writer_lookup_v1");
});

test("six distinct selections exhaust the batch offer without replaying the accepted operation", async () => {
  const f = await fixture("ea");
  for (let index = 0; index < 6; index++) {
    const target = index % 2 ? "invocation_2" : "invocation_1";
    f.invoke.mockResolvedValueOnce(reply({ ...search, slot: target, query: ["absent-" + Math.floor(index / 2)] }));
  }
  f.invoke.mockResolvedValueOnce(batchReply);
  await f.refine([[f.ids[0]!], [f.ids[1]!]]);
  expect(f.invoke).toHaveBeenCalledTimes(7);
  const { messages, format } = f.invoke.mock.calls[6]![0];
  expect(latestLookup(messages)).toMatchObject({ slot: "invocation_2", remainingLookups: 0 });
  expect(JSON.stringify(format)).not.toContain("search_result_text");
  expect(JSON.stringify(format)).not.toContain("read_result_lines");
  expect(f.ledger.current()).toEqual(f.head);
});

test("a successful lookup does not reset the assignment's single timeout retry", async () => {
  const f = await fixture("ea");
  const stall = ({ abortSignal }: { abortSignal: AbortSignal }) => new Promise<never>((_, reject) => {
    abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
  });
  f.invoke.mockImplementationOnce(stall);
  f.invoke.mockResolvedValueOnce(reply(search));
  f.invoke.mockImplementationOnce(stall);
  vi.useFakeTimers();
  try {
    const result = f.refine().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2 * 20_000);
    await expect(result).resolves.toMatchObject({
      name: "ModelStepTimeoutError", code: "execution_capability_refinement_timeout", modelStep: "capability.controls",
    });
    expect(f.invoke).toHaveBeenCalledTimes(3);
    expect(latestLookup(f.invoke.mock.calls[2]![0].messages)).toMatchObject({ slot, result: { status: "searched" } });
    expect(f.ledger.current()).toEqual(f.head);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  { name: "raw evidence", mode: "raw", offered: false, decision: search },
  { name: "empty selection", mode: "ea", offered: false, decision: search },
  { name: "unassigned slot", mode: "ea", offered: true, decision: { ...search, slot: "invocation_2" } },
  { name: "malformed range", mode: "ea", offered: true, decision: { ...read("wrong"), startLine: -1 } },
  { name: "mixed lookup and execution", mode: "ea", offered: true, decision: { ...search, invocations: {} } },
] as const)("Controls repairs $name without granting any lookup", async ({ name, mode, offered, decision }) => {
  const f = await fixture(mode);
  f.invoke.mockResolvedValueOnce(reply(decision));
  f.invoke.mockResolvedValueOnce(controlsReply({ query: "repaired" }));
  await expect(f.refine(name === "empty selection" ? [[]] : undefined)).resolves.toMatchObject({
    invocations: [{ controls: { path: "out-0", query: "repaired" } }],
  });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const [first, repaired] = f.invoke.mock.calls.map(([input]) => input);
  expect(JSON.stringify(first!.format).includes("search_result_text")).toBe(offered);
  if (name === "malformed range") {
    expect(JSON.stringify(repaired!.messages)).toContain("execution_result_start_line_invalid");
  } else {
    expect(repaired!.structuredOutputRepair).toBe("json_schema_violation");
  }
  expect(JSON.stringify(repaired!.messages)).not.toContain("runtime_writer_lookup_v1");
  expect(f.ledger.current()).toEqual(f.head);
});

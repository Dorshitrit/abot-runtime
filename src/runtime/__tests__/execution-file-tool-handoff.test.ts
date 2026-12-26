import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { fileHandoffFixture, createSelection, toolSelection, type HandoffModelInput } from "./support/execution-file-handoff-fixture.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";
import { filePayloadEvidence } from "./support/execution-file-payload-fixture.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResult } from "../context/request-tool-results.js";

const fixtures: Awaited<ReturnType<typeof fileHandoffFixture>>[] = [];
beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  resetDebugLoggerConfig();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.dispose()));
});
async function fixture(permission: "ask" | "full_access" = "full_access", selection?: Record<string, unknown>) {
  const f = await fileHandoffFixture(permission, selection);
  fixtures.push(f);
  await writeFile(join(f.root, "dependency.txt"), "CANONICAL_DEPENDENCY\r\n");
  return f;
}

function needEvidence(input: HandoffModelInput) {
  return filePayloadOutput(input.messages, "The text of the dependency is missing.", "evidence");
}

function legacyToolRequest(selection: unknown) {
  return "<<<TOOL 123456789abcdef0>>>\n" + JSON.stringify({ decision: selection }) + "\n<<<END 123456789abcdef0>>>";
}

function createBatch(paths: string[]) {
  return paths.map(path => {
    const { operationObjective, selectionControls, capabilityId } = createSelection(path);
    return { operationObjective, selectionControls, capabilityId };
  });
}

function createReceipts(input: HandoffModelInput) {
  return (input.messages as readonly ChatMessage[])
    .filter(message => message.role === "tool")
    .map(message => JSON.parse(message.content).result as RequestToolResult)
    .filter(result => result.capabilityId === "create_text");
}

test("EA can report a completed sibling and ask for missing evidence without another decision", async () => {
  const f = await fixture("full_access", {
    action: "invoke_capabilities", invocations: createBatch(["ready.txt", "pending.txt"]),
  });
  const clarify = "I wrote ready.txt. Which client name should I use for pending.txt?";
  const missing = "The client name is missing.";
  const author = (input: HandoffModelInput) => {
    const assignment = (input.messages as readonly ChatMessage[]).find(message =>
      message.content.startsWith('{"kind":"execution_file_assignment_v1"'));
    return JSON.parse(assignment!.content).path === "ready.txt"
      ? filePayloadOutput(input.messages, "Ready.\n")
      : filePayloadOutput(input.messages, missing, "evidence");
  };
  f.authors.push(author, author);
  f.decisions.push({ action: "respond" });
  const invoke = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async input => {
    const result = await invoke(input);
    return input.modelStep === "execution.response" ? { ...result, text: clarify } : result;
  });

  const result = await runRequestRunner(f.request);
  expect(result.output).toBe(clarify);
  expect(result.disposition).not.toBe("blocked");
  const decisions = f.inputs.filter(input => input.modelStep === "execution.decision");
  const responses = f.inputs.filter(input => input.modelStep === "execution.response");
  expect(decisions).toHaveLength(3);
  expect(responses).toHaveLength(1);
  const receipts = createReceipts(decisions[2]!);
  expect(receipts).toHaveLength(2);
  expect(receipts).toContainEqual(expect.objectContaining({
    outcome: "succeeded",
  }));
  expect(receipts).toContainEqual(expect.objectContaining({
    outcome: "failed",
    adapterResult: expect.objectContaining({
      stage: "before_external_execution", code: "payload_author_evidence_required", message: missing,
    }),
  }));
  expect(createReceipts(responses[0]!)).toEqual(receipts);
  expect(f.events.filter(event => event.name === "tool.completed")).toHaveLength(1);
  expect(await readFile(join(f.root, "ready.txt"), "utf8")).toBe("Ready.\n");
  await expect(readFile(join(f.root, "pending.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

test.each([["full_access", 1], ["full_access", 2], ["ask", 2]] as const)(
  "%s EA gathers evidence once and retries only the %i unexecuted writes", async (permission, count) => {
  const paths = ["one.txt", "two.txt", "ready.txt"];
  const invocations = createBatch(paths);
  const f = await fixture(permission, { action: "invoke_capabilities", invocations });
  f.decisions.push(toolSelection(), count === 1 ? createSelection(paths[0]) :
    { action: "invoke_capabilities", invocations: invocations.slice(0, count) });
  const calls = new Map<string, number>();
  const author: typeof f.authors[number] = input => {
    const messages = input.messages as ChatMessage[];
    const { path } = JSON.parse(messages.find(message =>
      message.content.startsWith('{"kind":"execution_file_assignment_v1"'))!.content);
    const n = (calls.get(path) ?? 0) + 1;
    calls.set(path, n);
    if (paths.slice(0, count).includes(path) && n === 1) return needEvidence(input);
    if (n === 2) expect(JSON.stringify(filePayloadEvidence(messages))).toContain("CANONICAL_DEPENDENCY");
    return filePayloadOutput(messages, "contents of " + path);
  };
  f.authors.push(...Array(paths.length + count).fill(author));
  let session = { request: f.request, state: f.state };
  let result = await runRequestRunner(session.request, { durableApproval: true });
  const approvals: string[] = [];
  while (result.kind === "awaiting_approval" && approvals.length < 5) {
    const decisions = result.continuation.preparedGroup.entries.flatMap(entry => {
      if (!entry.approvalRequest) return [];
      approvals.push(entry.capabilityId);
      return [{ approvalId: entry.approvalRequest.approvalId,
        actionFingerprint: entry.actionFingerprint, decision: { approved: true as const } }];
    });
    expect(decisions.length).toBeGreaterThan(0);
    session = await f.compose(JSON.parse(JSON.stringify(session.state.snapshot())));
    result = await runRequestRunner(session.request, { durableApproval: true,
      continuation: JSON.parse(JSON.stringify(result.continuation)), decisions });
  }
  expect(result.kind).toBe("completed");
  expect(approvals).toEqual(permission === "ask"
    ? ["create_text", "read_text", "create_text", "create_text"] : []);
  const decisions = f.inputs.filter(({ modelStep }) => modelStep === "execution.decision");
  expect(decisions).toHaveLength(5);
  const receipts = createReceipts(decisions[2]!);
  expect(receipts).toHaveLength(paths.length);
  expect(receipts.filter(result => result.adapterResult?.kind === "runtime_capability_rejection_v1" &&
    result.adapterResult.code === "payload_author_evidence_required")).toHaveLength(count);
  expect(f.events.filter(({ name }) => name === "tool.completed")).toHaveLength(paths.length + 1);
  expect(f.decisions).toHaveLength(0);
  for (const [index, path] of paths.entries()) {
    expect(calls.get(path)).toBe(index < count ? 2 : 1);
    expect(await readFile(join(f.root, path), "utf8")).toBe("contents of " + path);
  }
});

test.each([false, true])("EA selects the tool and passes its canonical result to a new write attempt, failed=%s", async (failed) => {
  const f = await fixture();
  f.decisions.push(toolSelection(failed ? "missing.txt" : "dependency.txt"), createSelection());
  f.authors.push(
    needEvidence,
    input => filePayloadOutput(input.messages, failed ? "Dependency is unavailable." : "CANONICAL_DEPENDENCY\r\n",
      failed ? "abort" : "write"),
  );
  await runRequestRunner(f.request);
  expect(f.inputs.map(({ modelStep }) => modelStep)).toEqual([
    "execution.decision", "execution.decision", "execution.file_payload.raw",
    "execution.decision", "execution.decision", "execution.file_payload.raw", "execution.decision", "execution.response",
  ]);
  const evidence = filePayloadEvidence(f.inputs[5]!.messages as ChatMessage[]);
  expect(evidence.settledCapabilityResults).toMatchObject([
    { capabilityId: "create_text", outcome: "failed",
      adapterResult: { code: "payload_author_evidence_required", stage: "before_external_execution" } },
    { capabilityId: "read_text", outcome: failed ? "failed" : "succeeded" },
  ]);
  if (!failed) expect(JSON.stringify(evidence)).toContain("CANONICAL_DEPENDENCY");
  if (failed) await expect(readFile(join(f.root, "target.txt"))).rejects.toThrow();
  else expect(await readFile(join(f.root, "target.txt"), "utf8")).toBe("CANONICAL_DEPENDENCY\r\n");
});

test.each(["target.txt", "intermediate.txt"])("an author-selected mutation of %s cannot execute or recurse", async (path) => {
  const f = await fixture();
  f.authors.push(() => legacyToolRequest(createSelection(path)));
  await runRequestRunner(f.request);
  await expect(readFile(join(f.root, path))).rejects.toThrow();
  await expect(readFile(join(f.root, "target.txt"))).rejects.toThrow();
  expect(f.authors).toHaveLength(0);
  expect(f.events.filter(({ name }) => name === "tool.completed")).toHaveLength(0);
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw")).toHaveLength(1);
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.decision")).toHaveLength(3);
});

test.each(["full_access", "ask"] as const)("EA can retry after gathering evidence in a batch with %s", async (permission) => {
  const f = await fixture(permission);
  await writeFile(join(f.root, "second.txt"), "SECOND_DEPENDENCY\n");
  f.decisions.push({ action: "invoke_capabilities", invocations: [
    { capabilityId: "read_text", selectionControls: { path: "dependency.txt" } },
    { capabilityId: "read_text", selectionControls: { path: "second.txt" } },
  ] }, createSelection());
  f.authors.push(
    needEvidence,
    (input) => {
      const evidence = filePayloadEvidence(input.messages as ChatMessage[]);
      const observations = evidence.settledCapabilityResults.filter((entry: { capabilityId: string }) => entry.capabilityId === "read_text");
      expect(observations).toHaveLength(2);
      expect(JSON.stringify(observations)).toContain("CANONICAL_DEPENDENCY");
      expect(JSON.stringify(observations)).toContain("SECOND_DEPENDENCY");
      return filePayloadOutput(input.messages, "COMBINED\n");
    },
  );
  const result = await runRequestRunner(f.request, { durableApproval: true });
  if (permission === "ask") {
    if (result.kind !== "awaiting_approval") throw new Error("expected_batch_approval");
    expect(result.continuation.preparedGroup.entries).toHaveLength(2);
    expect(result.continuation.preparedGroup.entries.every((entry) => entry.capabilityId === "read_text")).toBe(true);
    const restored = await f.compose(JSON.parse(JSON.stringify(f.state.snapshot())));
    const continuation = JSON.parse(JSON.stringify(result.continuation));
    const resumed = await runRequestRunner(restored.request, { durableApproval: true, continuation,
      decisions: continuation.preparedGroup.entries.map((entry: { approvalRequest: { approvalId: string }; actionFingerprint: string }) => ({
        approvalId: entry.approvalRequest.approvalId, actionFingerprint: entry.actionFingerprint, decision: { approved: true },
      })),
    });
    if (resumed.kind !== "awaiting_approval") throw new Error("expected_parent_write_approval");
    const next = JSON.parse(JSON.stringify(resumed.continuation));
    const again = await f.compose(JSON.parse(JSON.stringify(restored.state.snapshot())));
    const done = await runRequestRunner(again.request, { durableApproval: true, continuation: next,
      decisions: next.preparedGroup.entries.map((entry: { approvalRequest: { approvalId: string }; actionFingerprint: string }) => ({
        approvalId: entry.approvalRequest.approvalId, actionFingerprint: entry.actionFingerprint, decision: { approved: true },
      })),
    });
    expect(done.kind).toBe("completed");
  }
  expect(await readFile(join(f.root, "target.txt"), "utf8")).toBe("COMBINED\n");
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw")).toHaveLength(2);
});

test.each([true, false])("EA reads under a separate approval after cold restore, approved=%s", async (approved) => {
  const f = await fixture("ask");
  f.decisions.push(toolSelection(), createSelection());
  f.authors.push(needEvidence, input =>
    filePayloadOutput(input.messages, approved ? "APPROVED\n" : "Read denied.", approved ? "write" : "abort"));
  const waiting = await runRequestRunner(f.request, { durableApproval: true });
  if (waiting.kind !== "awaiting_approval") throw new Error("expected_tool_approval");
  await expect(readFile(join(f.root, "target.txt"))).rejects.toThrow();
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw")).toHaveLength(1);
  const restored = await f.compose(JSON.parse(JSON.stringify(f.state.snapshot())));
  const parked = waiting.continuation.ledger.state.calls.find(call => call.callId === waiting.continuation.preparedGroup.callId);
  expect([...(parked?.capabilityDiscovery?.capabilityIds ?? [])].sort()).toEqual([
    "create_text", "edit_text", "read_text",
  ]);
  expect(parked?.capabilityDiscovery).not.toHaveProperty("selectionPending");
  const continuation = JSON.parse(JSON.stringify(waiting.continuation));
  const resumed = await runRequestRunner(restored.request, { durableApproval: true, continuation,
    decisions: continuation.preparedGroup.entries.map((entry: { approvalRequest: { approvalId: string }; actionFingerprint: string }) => ({
      approvalId: entry.approvalRequest.approvalId, actionFingerprint: entry.actionFingerprint, decision: { approved },
    })),
  });
  const authors = f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw");
  expect(authors).toHaveLength(2);
  const evidence = filePayloadEvidence(authors[1]!.messages as ChatMessage[]);
  if (approved) expect(JSON.stringify(evidence)).toContain("CANONICAL_DEPENDENCY");
  else {
    expect(evidence.settledCapabilityResults.at(-1)).toMatchObject({
      capabilityId: "read_text", outcome: "failed",
      adapterResult: { code: "tool_approval_rejected", stage: "before_external_execution" },
    });
    expect(JSON.stringify(evidence)).not.toContain("CANONICAL_DEPENDENCY");
  }
  expect(JSON.stringify(authors[1]!.messages)).not.toContain("execution_file_tools_v1");
  if (!approved) {
    expect(resumed.kind).toBe("completed");
    await expect(readFile(join(f.root, "target.txt"))).rejects.toThrow();
    return;
  }
  if (resumed.kind !== "awaiting_approval") throw new Error("expected_original_write_approval");
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw")).toHaveLength(2);
  const next = JSON.parse(JSON.stringify(resumed.continuation));
  const again = await f.compose(JSON.parse(JSON.stringify(restored.state.snapshot())));
  const done = await runRequestRunner(again.request, { durableApproval: true, continuation: next,
    decisions: next.preparedGroup.entries.map((entry: { approvalRequest: { approvalId: string }; actionFingerprint: string }) => ({
      approvalId: entry.approvalRequest.approvalId, actionFingerprint: entry.actionFingerprint, decision: { approved: true },
    })),
  });
  expect(done.kind).toBe("completed");
  expect(await readFile(join(f.root, "target.txt"), "utf8")).toBe("APPROVED\n");
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw")).toHaveLength(2);
});

test.each([
  toolSelection(),
  { action: "invoke_capabilities", invocations: [
    { capabilityId: "read_text", selectionControls: { path: "dependency.txt" } },
    { capabilityId: "read_text", selectionControls: { path: "second.txt" } },
  ] },
  { action: "invoke_capability", capabilityId: "unavailable_tool", selectionControls: {} },
  { action: "invoke_capability", capabilityId: "read_text", selectionControls: { path: 123 } },
  { action: "respond" },
])("retired tool selection cannot execute or write: %j", async (selection) => {
  const f = await fixture();
  f.authors.push(() => legacyToolRequest(selection));
  await runRequestRunner(f.request);
  await expect(readFile(join(f.root, "target.txt"))).rejects.toThrow();
  expect(f.events.filter(({ name }) => name === "tool.completed")).toHaveLength(0);
  expect(JSON.stringify(f.inputs.at(-2)?.messages)).toContain("payload_model_output_invalid");
});

test.each(["source", "steering"])("a changed %s prevents the old write after tool approval", async (changed) => {
  const f = await fixture("ask");
  f.decisions.push(toolSelection());
  if (changed === "source") f.decisions.push(createSelection());
  f.authors.push(needEvidence);
  const waiting = await runRequestRunner(f.request, { durableApproval: true });
  if (waiting.kind !== "awaiting_approval") throw new Error("expected_tool_approval");
  if (changed === "source") await writeFile(join(f.root, "target.txt"), "EXTERNAL_CONTENT\n");
  else f.steering.append({ steerId: "cancel-write", text: "Do not write the file. Report only." });
  const continuation = JSON.parse(JSON.stringify(waiting.continuation));
  const restored = await f.compose(JSON.parse(JSON.stringify(f.state.snapshot())));
  const done = await runRequestRunner(restored.request, { durableApproval: true, continuation,
    decisions: continuation.preparedGroup.entries.map((entry: { approvalRequest: { approvalId: string }; actionFingerprint: string }) => ({
      approvalId: entry.approvalRequest.approvalId, actionFingerprint: entry.actionFingerprint, decision: { approved: true },
    })),
  });
  expect(done.kind).toBe("completed");
  expect(f.inputs.filter(({ modelStep }) => modelStep === "execution.file_payload.raw")).toHaveLength(1);
  if (changed === "source") expect(await readFile(join(f.root, "target.txt"), "utf8")).toBe("EXTERNAL_CONTENT\n");
  else await expect(readFile(join(f.root, "target.txt"))).rejects.toThrow();
});

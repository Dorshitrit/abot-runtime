import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { AGENT_NOTES_LIMIT, createAgentDatabase } from "../../agent-database/index.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { handleRunRequest } from "../request/handler.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  capsules, decision, filesystemScopeFixture, messages, type FilesystemModelInput, type FilesystemScriptCall,
} from "./support/filesystem-scope-integration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const kind = "agent_notes_v1";
const update = (notes: string) => decision({ action: "update_notes", notes, interaction: null });
const respond = decision({ action: "respond" });
const search = decision({ action: "search_tools", query: "tables" });
const more = decision({
  action: "invoke_capability", capabilityId: "read_tables", workingDirectory: ".",
  selectionControls: { operation: "note_details", argumentsJson: "{}" },
});
const save = (notes: string, first = true) => decision({
  action: "invoke_capability", capabilityId: "manage_tables", ...(first ? { workingDirectory: "." } : {}),
  selectionControls: { operation: "notes", argumentsJson: JSON.stringify({ notes }) },
});

function expectJournalOffer(input: FilesystemModelInput, visible: boolean) {
  const guidance = messages(input).filter(message =>
    message.role === "system" && message.content.includes("update_notes"));
  expect(guidance).toHaveLength(visible ? 1 : 0);
  expect(JSON.stringify(input.format ?? {}).includes("update_notes")).toBe(visible);
}

async function fixture(stable = false) {
  const f = await filesystemScopeFixture("execution-agent-v1");
  onTestFinished(f.close);
  const database = createAgentDatabase({
    runtimeDirectory: f.config.paths.runtimeDir, environmentId: f.config.runtimeId, withLock: withFileLock,
  });
  await database.changeAccess({ enabled: true, expectedRevision: 0 });
  const runtimeConfig = stable ? { ...f.config, models: {
    ...f.config.models!, providers: { openai: { type: "openai" as const } }, profiles: { scripted: {
      ...f.config.models!.profiles!.scripted!, provider: "openai", options: { prompt_cache_options: { mode: "implicit" } },
    } },
  } } : f.config;
  let turn = 0;
  async function chat(sessionId: string, calls: FilesystemScriptCall[],
    countWithNote?: number | ((input: readonly ChatMessage[]) => number), afterFirst?: () => Promise<unknown>) {
    await f.sessions.getOrCreateSession(sessionId);
    await f.sessions.updateSessionTitle(sessionId, "Existing chat");
    const script = f.script(calls);
    if (afterFirst) {
      const invoke = script.invoke.getMockImplementation()!;
      script.invoke.mockImplementationOnce(async input => {
        const output = await invoke(input);
        await afterFirst();
        return output;
      });
    }
    if (countWithNote) {
      const counter = vi.mocked(script.model.countInputTokens!);
      const original = counter.getMockImplementation()!;
      counter.mockImplementation(async params => {
        const result = await original(params);
        const messages = params.messages as readonly ChatMessage[];
        if (!result || !messages.some(message => message.content.includes(kind))) return result;
        return { ...result, inputTokens: typeof countWithNote === "number" ? countWithNote : countWithNote(messages) };
      });
    }
    const approval = vi.fn(async () => ({ approved: false }));
    await handleRunRequest({ send: (data: string) => f.events.push(JSON.parse(data)) } as unknown as WebSocket, {
      type: "run_request", requestId: "request-" + sessionId + "-" + ++turn, sessionId,
      input: "Let's work together.", agentMode: "reasoning", toolPermissionMode: "ask",
      modelPreference: { profileId: "scripted", scope: "all" },
    }, { runtimeConfig, sessionStore: f.sessions, toolRegistry: f.registry,
      modelGatewayClient: script.model, toolApprovalController: { requestToolApproval: approval } });
    script.assertComplete();
    expect(approval).not.toHaveBeenCalled();
    return script.invoke.mock.calls.map(([input]) => input);
  }
  return { database, chat };
}

it("delivers user-owned reply defaults without a summary and projects the user's clock", async () => {
  const { database, chat } = await fixture();
  const defaults = { firstName: "ExampleName", preferredLanguage: "he", responseStyle: "concise" };
  await database.change({ kind: "notes", requestId: "prefs", expectedRevision: 0,
    preferences: { ...defaults, timeZone: "Asia/Kathmandu" } });
  const calls = await chat("personal", [
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Done." },
  ]);
  for (const call of calls) {
    expect(capsules(call, kind)).toMatchObject([{ notes: "", preferences: defaults }]);
    expect(capsules(call, "runtime_request_time_v1")).toMatchObject([{ timeZone: "Asia/Kathmandu" }]);
  }
});

it.each([true, false])("updates only the summary on the first decision without discovery (stable %s)", async stable => {
  const { database, chat } = await fixture(stable);
  const details = "Private supporting detail";
  const notes = "🧭".repeat(AGENT_NOTES_LIMIT);
  await database.change({ kind: "notes", requestId: "seed", details, expectedRevision: 0 });
  const calls = await chat("direct", [
    { step: "execution.decision", output: update(notes) },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Saved." },
  ]);
  expectJournalOffer(calls[0]!, true);
  expect(JSON.stringify(calls[0]!.format)).not.toContain("manage_tables");
  if (stable) expect(capsules(calls[0]!, "runtime_execution_decision_contract_v1"))
    .toMatchObject([{ offered: { directActions: ["update_notes"] } }]);
  expect(capsules(calls[0]!, kind)).toMatchObject([{ notes: "", hasDetails: true }]);
  expect(capsules(calls[1]!, "runtime_execution_capability_result_v1")).toMatchObject([
    { result: { capabilityId: "manage_tables", outcome: "succeeded" } },
  ]);
  for (const input of calls.slice(1)) {
    expect(capsules(input, kind)).toMatchObject([{ notes, hasDetails: true }]);
    expect(JSON.stringify(messages(input)).split(notes)).toHaveLength(2);
    expect(messages(input).some(message => message.toolCalls?.[0]?.arguments.includes("representedControl"))).toBe(true);
  }
  expectJournalOffer(calls[2]!, false);
  expect(JSON.stringify(calls.map(input => input.messages))).not.toContain(details);
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes, details, revision: 2, updatedBy: "agent" });
});

it("counts and sends a single copy, restoring the original pair when the reference is omitted", async () => {
  const { chat } = await fixture();
  const marker = "distinctive-journey-marker";
  const notes = marker + ' "text"\n🧭';
  const measured: number[] = [];
  const calls = await chat("reference-budget", [
    { step: "execution.decision", output: update(notes) },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Saved." },
  ], input => {
    if (!input.some(message => message.role === "tool")) return 400;
    measured.push(JSON.stringify(input).split(marker).length - 1);
    return 32_000;
  });
  expect(measured.length).toBeGreaterThanOrEqual(2);
  expect(measured.every(count => count === 1)).toBe(true);
  for (const input of calls.slice(1)) {
    expect(capsules(input, kind)).toHaveLength(0);
    const wire = messages(input);
    const call = wire.flatMap(message => message.toolCalls ?? [])[0]!;
    expect(JSON.parse(call.arguments).invocation.controls.argumentsJson).toBe(JSON.stringify({ notes }));
    expect(wire.find(message => message.role === "tool")?.content).toContain(marker);
    expect(call.arguments).not.toContain("representedControl");
  }
});

it("links only the receipt for the current version even if an earlier write had identical text", async () => {
  const { chat } = await fixture();
  const current = "A stable preference that was restored";
  const intervening = "An intervening change";
  const calls = await chat("versions", [
    { step: "execution.decision", output: update(current) },
    { step: "execution.decision", output: update(intervening) },
    { step: "execution.decision", output: update(current) },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Saved." },
  ]);
  for (const input of calls.slice(3)) {
    const actions = messages(input).flatMap(message => message.toolCalls ?? [])
      .map(call => JSON.parse(call.arguments).invocation);
    expect(actions[0].controls.argumentsJson).toBe(JSON.stringify({ notes: current }));
    expect(actions[1].controls.argumentsJson).toBe(JSON.stringify({ notes: intervening }));
    expect(actions[2].representedControl).toEqual({ control: "argumentsJson", reference: kind, field: "notes" });
    expect(capsules(input, kind)).toMatchObject([{ notes: current }]);
  }
});

it("does not accept a guessed direct action when the summary is omitted", async () => {
  const { database, chat } = await fixture(true);
  const calls = await chat("guessed", [
    { step: "execution.decision", output: update("Unseen replacement") },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "No change." },
  ], 32_000);
  for (const input of calls) expectJournalOffer(input, false);
  expect(capsules(calls[1]!, "runtime_execution_capability_result_v1")).toHaveLength(0);
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes: "", revision: 0 });
});

it("can correct a rejected direct action without a search or a partial edit", async () => {
  const { database, chat } = await fixture(true);
  const calls = await chat("correct", [
    { step: "execution.decision", output: decision({ action: "update_notes", notes: null }) },
    { step: "execution.decision", output: update("  New summary 🧭  ") },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Saved." },
  ]);
  expectJournalOffer(calls[1]!, true);
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes: "  New summary 🧭  ", revision: 1 });
});

it.each([
  ["undiscovered operation", save("Wrong target")],
  ["extra field", decision({ action: "update_notes", notes: "Wrong", details: "Unseen" })],
  ["oversized summary", update("🧭".repeat(AGENT_NOTES_LIMIT + 1))],
])("rejects a direct write with %s before dispatch", async (_, output) => {
  const { database, chat } = await fixture();
  const calls = await chat("invalid", [
    { step: "execution.decision", output },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Skipped." },
  ]);
  expect(capsules(calls[1]!, "runtime_execution_capability_result_v1")).toHaveLength(0);
  expect(await database.query({ kind: "notes" })).toMatchObject({ revision: 0, notes: "", details: "" });
});

it("keeps a concurrent edit and shows the conflict and refreshed summary to the agent", async () => {
  const { database, chat } = await fixture();
  const calls = await chat("stale", [
    { step: "execution.decision", output: update("Stale") },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Changed elsewhere." },
  ], undefined, () => database.change({ kind: "notes", requestId: "manual", notes: "Newer", expectedRevision: 0 }));
  expect(JSON.stringify(calls[1]!.messages)).toContain("revision_conflict");
  expect(JSON.stringify(messages(calls[1]!))).toContain("Stale");
  expect(JSON.stringify(messages(calls[1]!))).not.toContain("representedControl");
  expect(capsules(calls[1]!, kind)).toMatchObject([{ notes: "Newer" }]);
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes: "Newer", revision: 1, updatedBy: "user" });
});

it.each([true, false])("uses one automatic note across chats and the response without a tool read (stable %s)", async stable => {
  const { database, chat } = await fixture(stable);
  const notes = "Prefer brief summaries. ראו רשימת משימות.";
  const calls = await chat("save", [
    { step: "execution.decision", output: search },
    { step: "execution.decision", output: save(notes) },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Done." },
  ]);
  expect(capsules(calls[1]!, "personal_tables_v1")[0]?.operations).toMatchObject({
    manage_tables: { notes: expect.any(String) }, read_tables: { note_details: expect.any(String) },
  });
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes, revision: 1, updatedBy: "agent" });
  for (const [index, input] of calls.entries()) {
    expect(capsules(input, kind)).toEqual([expect.objectContaining({
      authority: "passive_reference", role: "user", section: "summary", maxCharacters: 800,
      hasDetails: false, notes: index < 2 ? "" : notes,
    })]);
    expectJournalOffer(input, input.modelStep === "execution.decision");
    if (index >= 2) expect(JSON.stringify(messages(input)).split(notes)).toHaveLength(2);
  }
  const simple: FilesystemScriptCall[] = [
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Hello!" },
  ];
  const next = await chat("fresh", simple);
  for (const input of next) {
    expect(JSON.stringify(input.messages).split(notes)).toHaveLength(2);
    expect(capsules(input, kind)).toHaveLength(1);
  }
  expect(capsules(next[1]!, "personal_tables_v1")).toHaveLength(0);
  await database.changeAccess({ enabled: false, expectedRevision: 1 });
  const off = await chat("off", simple);
  for (const input of off) expectJournalOffer(input, false);
  expect(JSON.stringify(off.map(input => input.messages))).not.toMatch(/agent_notes_v1|Prefer brief summaries/);
});

it.each([true, false])("retrieves details on demand and drops automatic and retrieved references when disabled (stable %s)", async stable => {
  const { database, chat } = await fixture(stable);
  const details = "Private detail from the fixed record";
  await database.change({ kind: "notes", requestId: "private", details, expectedRevision: 0 });
  const calls = await chat("continuity", [
    { step: "execution.decision", output: search },
    { step: "execution.decision", output: more },
    { step: "execution.decision", output: save("Updated summary", false) },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Finished this task." },
  ]);
  expect(capsules(calls[0]!, kind)).toMatchObject([{ notes: "", section: "summary", hasDetails: true }]);
  expect(JSON.stringify(calls.slice(0, 2))).not.toContain(details);
  expect(JSON.stringify(calls[2]!.messages)).toContain(details);
  expect(capsules(calls[3]!, kind)).toMatchObject([{ notes: "Updated summary", hasDetails: true }]);
  expect(await database.query({ kind: "notes" })).toMatchObject({ details, notes: "Updated summary", revision: 2 });
  const simple: FilesystemScriptCall[] = [
    { step: "execution.decision", output: search },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Hello!" },
  ];
  await database.changeAccess({ enabled: false, expectedRevision: 1 });
  for (const id of ["continuity", "new-chat"]) {
    const off = await chat(id, simple);
    const wire = JSON.stringify(off.map(input => [input.messages, input.format]));
    if (id === "continuity") expect(wire).toContain("Finished this task.");
    expect(wire).not.toMatch(/agent_notes_v1|Agent Notes|update_notes|note_details|personal_tables_v1|read_tables|manage_tables|Updated summary|Private detail/);
  }
});

it("a sibling read cannot authorize an early edit until the page has reached the next decision", async () => {
  const { database, chat } = await fixture();
  await database.change({ kind: "notes", requestId: "seed", details: "Existing detail", expectedRevision: 0 });
  const write = (details: string) => ({
    capabilityId: "manage_tables", selectionControls: { operation: "notes", argumentsJson: JSON.stringify({ details }) },
  });
  const calls = await chat("batch", [
    { step: "execution.decision", output: search },
    { step: "execution.decision", output: decision({
      action: "invoke_capabilities", workingDirectory: ".",
      invocations: [
        { capabilityId: "read_tables", selectionControls: { operation: "note_details", argumentsJson: "{}" } },
        write("Too early"),
      ],
    }) },
    { step: "execution.decision", output: decision({ action: "invoke_capability", ...write("After delivery") }) },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Finished." },
  ]);
  const results = capsules(calls[2]!, "runtime_execution_capability_result_v1").map(entry => entry.result);
  expect(results).toMatchObject([
    { capabilityId: "read_tables", outcome: "succeeded" },
    { capabilityId: "manage_tables", outcome: "failed" },
  ]);
  expect(JSON.stringify(results[0])).toContain("Existing detail");
  expect(JSON.stringify(results[1])).toContain("notes_details_incomplete");
  expect(await database.query({ kind: "notes" })).toMatchObject({ revision: 2, details: "After delivery" });
});

it("revocation after tool search also removes the cached operations from the next decision", async () => {
  const { database, chat } = await fixture();
  const calls = await chat("revoked", [
    { step: "execution.decision", output: search },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Done." },
  ], undefined, () => database.changeAccess({ enabled: false, expectedRevision: 1 }));
  expect(capsules(calls[0]!, kind)).toHaveLength(1);
  expectJournalOffer(calls[0]!, true);
  expect(JSON.stringify(calls.slice(1).map(input => [input.messages, input.format])))
    .not.toMatch(/agent_notes_v1|Agent Notes|update_notes|note_details|personal_tables_v1|read_tables|manage_tables/);
});

it("a full 800-character cell yields to the next decision's reserve and cannot be overwritten unseen", async () => {
  const { database, chat } = await fixture();
  const notes = "🧭".repeat(800);
  await database.change({ kind: "notes", requestId: "seed", notes, expectedRevision: 0 });
  const limit = 32_000 - 1000 - 200 - 2048;
  const calls = await chat("tight", [
    { step: "execution.decision", output: search },
    { step: "execution.decision", output: save("wrong") },
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "No change." },
  ], limit + 1);
  expect(capsules(calls[0]!, "personal_tables_v1")).toHaveLength(1);
  expect(JSON.stringify(calls[2]!.messages)).toContain("notes_not_in_context");
  for (const input of calls) {
    expect(JSON.stringify(input.messages)).not.toMatch(/agent_notes_v1|🧭/u);
    expectJournalOffer(input, false);
  }
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes, revision: 1 });
  const recovered = await chat("room", [
    { step: "execution.decision", output: respond },
    { step: "execution.response", output: "Done." },
  ], limit);
  expectJournalOffer(recovered[0]!, true);
  for (const input of recovered) expect(capsules(input, kind)).toEqual([expect.objectContaining({ notes })]);
});

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createSuperResultHandoffDigestLookup } from "../context/super-result-handoff-digests.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/store.js";
import { projectSelectedDependencyResultSources } from "../context/semantic-compaction/super-dependency-result-source.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/payload-contracts.js";
import { plannerDependencyFixture } from "./support/planner-dependency-compaction-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { dependencyResultCompactionFixture } from "./support/dependency-result-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

async function recordedDependency(recipient: "planner" | "worker", selectPriorOwner = true) {
  const f = await dependencyResultCompactionFixture();
  await f.compact();
  await f.commit({ authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: f.call.callId, outcome: "completed", summary: "Completed the independent assessment." });
  const prior = f.ledger.current().state.results.at(-1)!;
  const refs = selectPriorOwner ? [f.selected.resultRef, prior.resultRef] : [f.selected.resultRef];
  await f.commit({ authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: recipient, objective: "Check the selected prior result.", dependencyResultRefs: refs });
  const head = f.ledger.current();
  const receiver = head.state.calls.at(-1)!;
  const selected = head.state.results.find(result => result.resultRef === f.selected.resultRef)!;
  return { f, head, receiver, selected };
}

test.each(["planner", "worker"] as const)("only the selected canonical result's digest may reach a sibling %s", async recipient => {
  const { f, head, receiver, selected } = await recordedDependency(recipient);
  const store = { ...f.store, findByCallIds: vi.fn(f.store.findByCallIds), materializeSource: vi.fn(f.store.materializeSource) };
  const lookup = createSuperResultHandoffDigestLookup(head, receiver, store, f.prompt);
  expect(store.findByCallIds).not.toHaveBeenCalled();
  expect(lookup({ ...selected })).toBeUndefined();
  expect(lookup(f.unselected)).toBeUndefined();
  expect(store.materializeSource).not.toHaveBeenCalled();
  const digest = lookup(selected);
  expect(digest).toEqual(f.store.get(f.scopeId)!.sourceDigests.find(row => row.sourceRef === "dependency-result:" + selected.resultRef));
  const materializations = store.materializeSource.mock.calls.length;
  expect(materializations).toBeGreaterThan(0);
  expect(lookup(selected)).toBe(digest);
  expect(store.materializeSource).toHaveBeenCalledTimes(materializations);
  expect(store.findByCallIds).toHaveBeenCalledTimes(1);
});

test("a short source retained verbatim stays in its original result field", async () => {
  const { f, head, receiver, selected } = await recordedDependency("worker");
  const checkpoint = f.store.get(f.scopeId)!;
  f.store.commit({ ...checkpoint, sourceDigests: checkpoint.sourceDigests.map(row => {
    const source = f.store.materializeSource(row.sourceRef, row.sourceFingerprint)!;
    return { ...row, digest: `Retained source (verbatim):\n${source.content}\nEnd of retained source.` };
  }) });
  expect(createSuperResultHandoffDigestLookup(head, receiver, f.store, f.prompt)(selected)).toBeUndefined();
});

test("an otherwise identical report compressed by an unselected sibling cannot supply a digest", async () => {
  const { f, head, receiver, selected } = await recordedDependency("worker", false);
  expect(createSuperResultHandoffDigestLookup(head, receiver, f.store, f.prompt)(selected)).toBeUndefined();
});

test("a matching source reference cannot replace materialization, request binding, or an earlier revision", async () => {
  const { f, head, receiver, selected } = await recordedDependency("planner");
  const lookup = (store: typeof f.store, prompt = f.prompt) => createSuperResultHandoffDigestLookup(head, receiver, store, prompt)(selected);
  const checkpoint = f.store.get(f.scopeId)!;
  expect(() => lookup(f.store, "another request")).toThrow("context_compaction_checkpoint_request_invalid");
  expect(() => lookup({ ...f.store, materializeSource: () => undefined })).toThrow("context_compaction_source_materialization_missing");
  expect(lookup({ ...f.store, findByCallIds: () => [{ ...checkpoint, sourceRevision: head.revision }] })).toBeUndefined();
  expect(lookup({ ...f.store, findByCallIds: () => [{ ...checkpoint, sourceRevision: head.revision + 1 }] })).toBeUndefined();
  expect(createSuperResultHandoffDigestLookup(head, { ...receiver }, f.store, f.prompt)(selected)).toBeUndefined();
});

test("inherited Worker evidence cannot acquire receipt fields from an earlier direct result view", async () => {
  const f = await plannerDependencyFixture({ sharedInherited: true });
  const ref = f.inherited!.resultRef;
  const root = f.selected.find(result => result.workerReportBinding?.dependencies.some(row => row.resultRef === ref))!;
  const commit = (command: unknown) => commitDependencyCommand(f.ledger, command);
  const close = () => commit({ authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: f.ledger.current().state.activeCallId, outcome: "completed", summary: "Checked the assigned evidence." });
  const open = (dependencyResultRefs: string[]) => commit({ authority: "active_role", type: "open_child", callerCallId: "call-1",
    roleId: "worker", objective: "Check the inherited result.", dependencyResultRefs });
  await close();
  await open([root.resultRef]);
  await close();
  const previous = f.ledger.current().state.results.at(-1)!;
  await open([root.resultRef, previous.resultRef]);
  const head = f.ledger.current();
  const call = head.state.calls.at(-1)!;
  const inherited = head.state.results.find(result => result.resultRef === ref)!;
  const store = createRequestContextCompactionStore();
  const record = (ownerRef: string, sourceRef: string) => {
    const owner = head.state.results.find(result => result.resultRef === ownerRef)!;
    const producer = head.state.calls.find(frame => frame.callId === owner.producerCallId)!;
    const source = projectSelectedDependencyResultSources(head, producer).find(row => row.sourceRef === sourceRef)!;
    store.registerSources([source]);
    store.commit({
      kind: "runtime_semantic_compaction_checkpoint_v2", requestId: head.state.requestId,
      currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(producer.objective!),
      roleId: "worker", callId: producer.callId, scopeId: `worker:${producer.callId}:request-tool-results`,
      contextLane: "role_continuation", allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
      sourceRevision: owner.receipt!.sourceRevision, sourceDigests: [{ sourceRef, sourceFingerprint: source.sourceFingerprint, digest: sourceRef }],
      continuation: compactContinuation({ currentState: "The previous worker reviewed its assigned view." }),
    });
  };
  record(root.resultRef, "dependency-result:" + ref);
  expect(createSuperResultHandoffDigestLookup(head, call, store, f.request.prompt)(inherited)).toBeUndefined();
  const narrow = "inherited-dependency-result:" + ref;
  record(previous.resultRef, narrow);
  expect(createSuperResultHandoffDigestLookup(head, call, store, f.request.prompt)(inherited)?.sourceRef).toBe(narrow);
});

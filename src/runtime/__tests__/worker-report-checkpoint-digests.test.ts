import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createWorkerReportDigestProjection } from "../context/super-worker-report-checkpoint-digests.js";
import { workerReportCheckpointDigestFixture } from "./support/worker-report-checkpoint-digests-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("the Worker shares the four-source checkpoint while the Supervisor retains each independent report", async () => {
  const { digests, supervisorInput, secondInput, firstResult, secondResult } = await workerReportCheckpointDigestFixture();
  for (const messages of [supervisorInput.messages, secondInput.messages]) {
    const input = JSON.stringify(messages);
    expect(input).not.toContain("OMITTED_SOURCE_PAYLOAD_");
    for (const { sourceRef, sourceFingerprint, digest } of digests) {
      expect(input).toContain(sourceRef);
      expect(input).toContain(sourceFingerprint);
      expect(input).toContain(digest);
      if (messages === secondInput.messages) expect(input.split(digest)).toHaveLength(2);
    }
  }
  if (!Array.isArray(supervisorInput.messages)) throw new Error("Expected the Supervisor's gateway messages.");
  const children = supervisorInput.messages.filter((message) => message.role === "user").flatMap((message) => {
    try { return [JSON.parse(message.content)]; } catch { return []; }
  });
  const reportFor = (ref: string) => {
    const child = children.find((row) => row?.kind === "runtime_child_result" && row.resultRef === ref);
    const { dependencyResultRefs, ...report } = JSON.parse(child.summary);
    expect(dependencyResultRefs).toEqual(child.evidence.dependencyResults.map((row: { resultRef: string }) => row.resultRef));
    expect(report).not.toHaveProperty("evidence");
    return { ...report, evidence: child.evidence };
  };
  const owner = reportFor(firstResult.resultRef);
  const dependent = reportFor(secondResult.resultRef);
  const savedOwner = JSON.parse(firstResult.summary);
  const storedTools = savedOwner.evidence.requestToolResults.semanticCheckpoint;
  expect(storedTools.continuation).toBeDefined();
  delete storedTools.continuation;
  storedTools.presenceEffect = "passive_source_evidence_not_current_intent_or_completion";
  expect(owner).toEqual(savedOwner);
  const savedDependent = JSON.parse(secondResult.summary);
  const storedDependency = savedDependent.evidence.dependencyResults[0].semanticCheckpoints[0];
  expect(storedDependency.continuation).toBeDefined();
  delete storedDependency.continuation;
  const { sourceDigests, ...visible } = dependent.evidence.dependencyResults[0].semanticCheckpoints[0];
  const { sourceDigests: stored, ...metadata } = storedDependency;
  expect(visible).toEqual(metadata);
  expect(sourceDigests).toMatchObject(stored.map(({ sourceRef, sourceFingerprint }: typeof digests[number]) =>
    ({ sourceRef, sourceFingerprint })));
  expect(dependent).toMatchObject({ callId: savedDependent.callId, executionOutcomes: savedDependent.executionOutcomes });
});

test("rewording one digest at the same source fingerprint and revision preserves both accounts", async () => {
  const revised = "Updated interpretation of the first inspection.";
  const { digests, supervisorInput, secondInput } = await workerReportCheckpointDigestFixture(revised);
  for (const messages of [supervisorInput.messages, secondInput.messages]) {
    const input = JSON.stringify(messages);
    expect(input).not.toContain("OMITTED_SOURCE_PAYLOAD_");
    expect(input.split(digests[0]!.digest)).toHaveLength(2);
    expect(input.split(revised)).toHaveLength(2);
    for (const unchanged of digests.slice(1)) {
      expect(input).toContain(unchanged.digest);
      if (messages === secondInput.messages) expect(input.split(unchanged.digest)).toHaveLength(2);
    }
  }
});

test.each(["absent", "cropped"] as const)("a %s owner keeps the dependent Worker's original checkpoint in full", async mode => {
  const { followUpHead, digests, firstResult, secondResult } =
    await workerReportCheckpointDigestFixture(undefined, "own", false, "full");
  const head = followUpHead!;
  const call = head.state.calls.at(-1)!;
  const project = createWorkerReportDigestProjection(head, call.callId);
  const firstDigest = digests[0]!.digest;
  const croppedSummary = firstResult.summary.slice(0, firstResult.summary.indexOf(firstDigest) + firstDigest.length);
  expect(croppedSummary).toContain(firstDigest);
  expect(croppedSummary).not.toContain(digests.at(-1)!.digest);
  const row = ({ resultRef, producerCallId, roleId, outcome, summary }: typeof firstResult) =>
    ({ resultRef, producerCallId, roleId, outcome, summary });
  const assignment = (owner?: string) => ({
    role: "user" as const,
    content: JSON.stringify({
      kind: "runtime_worker_assignment", callId: call.callId, parentCallId: call.parentCallId,
      depth: call.depth, invocationAttempt: call.activationCount,
      dependencyResults: [...(owner ? [{ ...row(firstResult), summary: owner }] : []), row(secondResult)],
    }),
  });
  const intact = project([assignment(firstResult.summary)])[0]!;
  expect(JSON.parse(intact.content).dependencyResults[1].summary).toContain("digestReference");
  const input = assignment(mode === "cropped" ? croppedSummary : undefined);
  const projected = project([input])[0]!;
  expect(projected).toEqual(input);
  const dependent = JSON.parse(projected.content).dependencyResults.at(-1).summary;
  expect(dependent).toBe(secondResult.summary);
  expect(dependent).not.toContain("OMITTED_SOURCE_PAYLOAD_");
  for (const { digest } of digests) expect(dependent.split(digest)).toHaveLength(2);
});

test("short inherited digests stay in place when a reference would be longer", async () => {
  const { secondInput } = await workerReportCheckpointDigestFixture(undefined, "inherited", true);
  expect(JSON.stringify(secondInput.messages)).not.toContain("digestReference");
  if (!Array.isArray(secondInput.messages)) throw new Error("Expected gateway messages.");
  const copies = secondInput.messages.filter(message => message.role === "user")
    .flatMap(message => message.content.match(/"digest":"OK"/gu) ?? []);
  expect(copies).toHaveLength(8);
});

test("a Worker and Supervisor can resolve selected inherited digests without attributing executions to the reporter", async () => {
  const { request, digests, firstResult, secondResult, secondInput, supervisorInput } =
    await workerReportCheckpointDigestFixture(undefined, "inherited");
  const saved = JSON.parse(firstResult.summary).evidence.requestToolResults.semanticCheckpoint;
  expect(saved.coveredResults).toEqual([]);
  expect(saved.coveredSources).toEqual(digests);
  const original = JSON.parse(secondResult.summary).evidence.dependencyResults[0].semanticCheckpoints[0];
  expect(original.sourceDigests).toEqual(digests);
  expect(request.contextCompactionStore!.get(saved.scopeId)?.sourceDigests).toEqual(digests);

  for (const input of [secondInput, supervisorInput]) {
    if (!Array.isArray(input.messages)) throw new Error("Expected gateway messages.");
    const rows = input.messages.flatMap(message => {
      if (message.role !== "user") return [];
      try { return [JSON.parse(message.content)]; } catch { return []; }
    });
    const previous = rows.find(row => row?.source === "previous_worker");
    const child = (ref: string) => rows.find(row => row?.kind === "runtime_child_result" && row.resultRef === ref);
    const worker = input === secondInput;
    const anchor = worker ? previous.semanticCheckpoint : child(firstResult.resultRef).evidence.requestToolResults.semanticCheckpoint;
    const dependency = worker ? previous.dependencyResults[0] : child(secondResult.resultRef).evidence.dependencyResults[0];
    expect(dependency.resultRef).toBe(firstResult.resultRef);
    const { continuation, ...sourceEvidence } = saved;
    expect(continuation).toBeDefined();
    expect(anchor).toEqual({ ...sourceEvidence, presenceEffect: "passive_source_evidence_not_current_intent_or_completion" });
    const copy = dependency.semanticCheckpoints[0];
    if (!worker) {
      expect(copy.scopeId).toBe(saved.scopeId);
      expect(copy.sourceRevision).toBe(original.sourceRevision);
      expect(copy).not.toHaveProperty("continuation");
      continue;
    }
    for (const [i, { sourceRef, sourceFingerprint, digest }] of digests.entries()) {
      expect(JSON.stringify(input.messages).split(digest)).toHaveLength(2);
      expect(copy.sourceDigests[i]).toMatchObject({ sourceRef, sourceFingerprint,
        digestReference: { resultRef: firstResult.resultRef } });
      expect(copy.sourceDigests[i]).not.toHaveProperty("digest");
    }
    const { continuation: producerState, ...evidence } = original;
    expect(producerState).toBeDefined();
    expect({ ...copy, sourceDigests: anchor.coveredSources }).toEqual(evidence);
  }
});

test("inherited digests require the same visible report, request, checkpoint revision and exact source", async () => {
  const { secondHead, firstResult, secondResult, digests } = await workerReportCheckpointDigestFixture(undefined, "inherited");
  const call = secondHead.state.calls.find(frame => frame.callId === secondHead.state.activeCallId)!;
  const checkpoint = JSON.parse(secondResult.summary).evidence.dependencyResults[0].semanticCheckpoints[0];
  const project = createWorkerReportDigestProjection(secondHead, call.callId);
  const render = (changes: Record<string, unknown>, summary = firstResult.summary) => {
    const record = { kind: "runtime_worker_capability_execution_assignment", callId: call.callId,
      parentCallId: call.parentCallId, depth: call.depth, invocationAttempt: call.activationCount,
      dependencyResults: [{ resultRef: firstResult.resultRef, producerCallId: firstResult.producerCallId,
        roleId: firstResult.roleId, outcome: firstResult.outcome, summary, semanticCheckpoints: [{ ...checkpoint, ...changes }] }] };
    const message = { role: "user" as const, content: JSON.stringify(record) };
    return JSON.parse(project([message])[0]!.content).dependencyResults[0].semanticCheckpoints[0].sourceDigests;
  };
  expect(render({})[0].digestReference.resultRef).toBe(firstResult.resultRef);
  expect(render({}, firstResult.summary.slice(0, -1))).toEqual(digests);
  expect(render({}, "")).toEqual(digests);
  for (const changes of [{ requestId: "different" }, { sourceRevision: checkpoint.sourceRevision - 1 },
    { scopeId: "worker:another:request-tool-results" }, { callId: "another" }]) {
    expect(render(changes)).toEqual(digests);
  }
  for (const changes of [{ sourceRef: "different" }, { sourceFingerprint: digests[1]!.sourceFingerprint },
    { digest: digests[0]!.digest + " " }]) {
    const changed = { ...digests[0], ...changes };
    expect(render({ sourceDigests: [changed, ...digests.slice(1)] })[0]).toEqual(changed);
  }
});

import { expect } from "vitest";
import type { ChatMessage } from "../../../model-gateway/types.js";
import { scanCompactionSources } from "../../context/model-step-compaction-projection.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionCheckpoint, type SemanticCompactionDigest } from "../../context/semantic-compaction/contracts.js";
import { buildExecutionCapabilityResultSource } from "../../steps/execution-agent/capability-result-context.js";
import { buildExecutionAgentInput } from "../../steps/execution-agent/input.js";
import { runExecutionAgentDecision } from "../../steps/execution-agent/run.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./execution-controls-evidence-fixture.js";
import { deriveTestRequestExecutionScope } from "./request-execution-scope.js";
import { compactContinuation, readCompactionEnvelope } from "./semantic-compaction-contract-fixture.js";
import { isSemanticCheckpointMeasurement } from "./semantic-compaction-replacement-fixture.js";

type Scenario = "at_capacity" | "malformed" | "fixed_floor" | "aborted" | "no_progress" | "prior_rescue" | "consumer_degraded" | "estimated_response" | "secondary_exceeded" | "lost_measurement" | "gained_measurement";
const rescueKind = "runtime_semantic_compaction_digest_repair_v1";
const limit = 32_000 - 4_096 - 1_200;
const digestLengths = [2322, 2023, 1878];

function checkpointOnWire(messages: readonly ChatMessage[]) {
  for (const { content } of messages) {
    try {
      const entry = JSON.parse(content);
      if (entry.kind === "runtime_semantic_compaction_checkpoint_v2")
        return entry as { coveredSources: SemanticCompactionDigest[] };
    } catch { /* Raw tool/system messages also travel in the decision envelope. */ }
  }
  return undefined;
}

export async function intermediateCheckpointFixture(mode?: Scenario) {
  const abort = new AbortController();
  const cancelled = new Error("cancelled during standalone checkpoint measurement");
  const f = await createControlsEvidenceFixture({ abortSignal: abort.signal });
  const secondary = ["consumer_degraded", "estimated_response", "secondary_exceeded", "gained_measurement"].includes(mode ?? "");
  const modelPolicy = f.request.modelPolicy!;
  const request = deriveTestRequestExecutionScope(f.request, {
    runnerConfig: { ...f.request.runnerConfig,
      context: { outputReserveTokens: 4096, safetyReserveTokens: 1200, attachmentReserveTokens: 0 } },
    ...(secondary ? { modelPolicy: { ...modelPolicy,
      profiles: { ...modelPolicy.profiles, response: { provider: "openai", model: "response", contextWindowTokens: 40_000 } },
      defaults: { ...modelPolicy.defaults, steps: { ...modelPolicy.defaults?.steps, "execution.response": "response" } },
    } } : {}),
  });
  const options = () => ({ head: f.ledger.current(), call: activeEvidenceCall(f.ledger.current()),
    steeringSnapshot: f.steering.snapshot(), includeAcknowledgement: false, includeTitle: false, allowPlanner: true, allowAuditor: true });
  const scopeId = "role:supervisor:call-1:continuation";
  const sources = () => {
    const head = f.ledger.current();
    const overrides = head.state.capabilityExecutions.map(execution => buildExecutionCapabilityResultSource(head, execution));
    const input = buildExecutionAgentInput(request, options());
    return scanCompactionSources(input.messages, scopeId, new Map(overrides.map(source => [source.sourceRef, source]))).map(row => row.source);
  };
  for (let n = 0; n < 8; n++) await f.addResult(`Observed value ${n}.`, { target: `observation-${n}.txt` });
  const priorSources = sources();
  expect(priorSources).toHaveLength(16);
  const fact = (i: number) => `${i % 2 ? "Observation recorded" : "Read requested"} for observation-${Math.floor(i / 2)}.txt.`;
  // Even the largest old digest stays intact whenever repairing the new evidence is enough.
  const priorSlot = mode === "prior_rescue" ? 7 : 6;
  const held = priorSources.map(({ sourceRef, sourceFingerprint }, i) => ({
    sourceRef, sourceFingerprint, digest: i === priorSlot ? fact(i).padEnd(3000, " Preserved evidence.") : fact(i),
  }));
  const priorContinuation = compactContinuation({ currentState: "Sixteen prior sources covered." });
  const continuation = compactContinuation({ currentState: "Continuing the observation review." });
  const prior: SemanticCompactionCheckpoint = { kind: "runtime_semantic_compaction_checkpoint_v2", scopeId,
    requestId: request.requestId, roleId: options().call.roleId, callId: options().call.callId,
    currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(request.prompt), sourceRevision: options().head.revision,
    contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
    sourceDigests: held, continuation: priorContinuation };
  const store = request.contextCompactionStore!;
  store.registerSources(priorSources);
  store.commit(prior);
  const firstResultId = await f.addResult("Observed value 8.", { target: "observation-8.txt" });
  const lastResultId = await f.addResult("Observed value 9.", { target: "observation-9.txt" });
  const allSources = sources();
  const resultRefs = [`tool-result:${firstResultId}`, `tool-result:${lastResultId}`];
  const newResults = allSources.filter(source => resultRefs.includes(source.sourceRef));
  expect(newResults.map(source => source.sourceRef)).toEqual(resultRefs);
  const inventory = [...priorSources, ...newResults];
  expect(inventory).toHaveLength(18);
  if (mode === "prior_rescue") {
    const notes = buildExecutionAgentInput(request, options()).runNotes;
    expect(held[priorSlot]!.sourceRef).toMatch(/^tool-result:/u);
    expect(notes?.indexPrevious(prior).sourceDigests[priorSlot]).toEqual(held[priorSlot]);
  }
  const expectedDigests = [...held, ...newResults.map(source => ({
    sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: fact(allSources.indexOf(source)),
  }))];
  const firstDigest = expectedDigests[16]!.digest;
  const standalone: number[] = [];
  const floors: number[][] = [];
  const fullDecision: number[] = [];
  const responseCounts: (number | undefined)[] = [];
  let lostMeasurement = false;
  const folds: string[][] = [];
  const rescues: string[] = [];
  let attempts = 0;
  let survivor: string | undefined;
  f.countInputTokens.mockImplementation(async input => {
    const messages = input.messages as readonly ChatMessage[];
    const checkpoint = checkpointOnWire(messages);
    let inputTokens = 1500;
    const responseProfile = secondary && input.modelStep === "execution.response";
    if (input.modelStep === "context.compact") {
      // Exercise intermediate recovery even when the queue is offered as one batch.
      const batch = readCompactionEnvelope(messages).newSources ?? [];
      if (batch.length > 1) inputTokens = 31_000;
    } else if (responseProfile && checkpoint && isSemanticCheckpointMeasurement(messages)) {
      if (mode === "estimated_response" || (mode === "gained_measurement" && !rescues.length)) {
        responseCounts.push(undefined);
        return undefined; // This consumer uses its own tokenizer estimate.
      }
      const digest = checkpoint.coveredSources[16]!.digest;
      if (mode === "secondary_exceeded") inputTokens = 34_000 + digest.length;
      else if (mode === "gained_measurement") inputTokens = 1200;
      else inputTokens = digest === "." ? 1400 : digest === firstDigest ? 7201 : 7200;
      if (checkpoint.coveredSources.length === 17) responseCounts.push(inputTokens);
    } else if (isSemanticCheckpointMeasurement(messages) && checkpoint) {
      const rows = checkpoint.coveredSources;
      if (rows.length === 17) {
        const { digest } = rows[16]!;
        const length = digest.length;
        if (digest === ".") floors.push(rows.flatMap((row, i) => row.digest === "." ? [i] : []));
        if (mode !== "fixed_floor" && mode !== "no_progress" && mode !== "prior_rescue") {
          expect(rows[priorSlot]).toEqual(held[priorSlot]);
        }
        inputTokens = (mode === "secondary_exceeded" ? 5000 : 26_000) + length;
        if (mode === "at_capacity") inputTokens = limit;
        // Replacing the new fact with one character still exceeds capacity by one token.
        if (mode === "prior_rescue") inputTokens = limit - held[priorSlot]!.digest.length + rows[priorSlot]!.digest.length + length;
        if (mode === "fixed_floor") inputTokens = Math.max(inputTokens, limit + 1);
        if (mode === "no_progress" && rescues.length && length > 1) inputTokens = 26_000 + digestLengths[2]!;
        if (mode === "lost_measurement" && rescues.length && digest === firstDigest) {
          lostMeasurement = true;
          return undefined;
        }
        if (mode === "aborted" && rescues.length && digest === firstDigest) abort.abort(cancelled);
        standalone.push(inputTokens);
      } else {
        if (rows.length === 18) survivor = rows[16]!.digest;
        inputTokens = rows.length === 16 ? 9263 : 8500;
      }
    } else if (input.modelStep === "execution.decision") {
      const roles = messages.map(message => message.role);
      const coversLastResult = checkpoint?.coveredSources.some(source => source.sourceRef === resultRefs[1]);
      inputTokens = coversLastResult ? 25_000 : roles.includes("tool") ? 31_000 : 8000;
      fullDecision.push(inputTokens);
    }
    const profileId = responseProfile ? "response" : "test";
    return { inputTokens, profileId, provider: "openai", model: profileId, contextWindowTokens: responseProfile ? 40_000 : 32_000,
      source: "provider_input_token_count" };
  });
  f.invoke.mockImplementation(async input => {
    if (input.modelStep === "execution.decision") return { text: JSON.stringify({ decision: { action: "respond" } }), meta: {} };
    if (input.modelStep !== "context.compact") throw new Error(`unexpected incident step: ${input.modelStep}`);
    expect(store.get(scopeId)).toEqual(prior);
    const e = readCompactionEnvelope(input.messages as readonly ChatMessage[]);
    const fresh = e.newSources!;
    expect(fresh).toHaveLength(1);
    expect(e).not.toHaveProperty("previousSourceDigests");
    expect(e).not.toHaveProperty("previousCheckpoint");
    const { sourceRef, sourceKey, content } = fresh[0]!;
    const slot = inventory.findIndex(source => source.sourceRef === sourceRef);
    expect(sourceKey).toBe(`source_${slot}`);
    if (e.kind === rescueKind && slot === priorSlot) {
      expect(["no_progress", "prior_rescue"]).toContain(mode);
      expect(e).toMatchObject({ heldDigest: held[slot]!.digest });
      expect(content).toContain("observation-3.txt");
      if (mode === "prior_rescue") expect(content).toContain("Observed value 3.");
      else expect(content).toBe(inventory[slot]!.content);
      rescues.push(sourceRef);
      return { text: JSON.stringify({ [sourceKey]: fact(slot) }), meta: {} };
    }
    expect(JSON.stringify(input.messages)).not.toContain(held[priorSlot]!.digest);
    expect([16, 17]).toContain(slot);
    expect(content).toContain(`observation-${slot - 8}.txt`);
    expect(content).toContain(`Observed value ${slot - 8}.`);
    if (e.kind === rescueKind) {
      expect(slot).toBe(16);
      rescues.push(sourceRef);
      return { text: JSON.stringify({ [sourceKey]: firstDigest }), meta: {} };
    }
    folds.push([sourceRef]);
    const replacement = { [sourceKey]: expectedDigests[slot]!.digest };
    if (slot === 16) {
      expect(e.previousContinuation).toEqual(priorContinuation);
      const length = digestLengths[attempts++]!;
      if (mode !== "prior_rescue" && mode !== "at_capacity") replacement[sourceKey] = firstDigest.padEnd(length, " Repeated observation.");
      if (mode === "malformed" && attempts === 3) delete replacement[sourceKey];
    } else {
      expect(e.previousContinuation).toEqual(continuation);
      expect(JSON.stringify(input.messages)).not.toContain(firstDigest);
    }
    return { text: JSON.stringify({ sourceDigests: replacement, continuation }), meta: {} };
  });
  return { run: () => runExecutionAgentDecision(request, options()), prior, store, scopeId, inventory, expectedDigests, firstDigest,
    cancelled, folds, rescues, standalone, floors, fullDecision, responseCounts, continuation, invoke: f.invoke, survivor: () => survivor, lostMeasurement: () => lostMeasurement,
    decisionCheckpoint: () => checkpointOnWire(f.invoke.mock.calls.find(([call]) => call.modelStep === "execution.decision")![0].messages as readonly ChatMessage[]) };
}

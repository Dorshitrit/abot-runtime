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
import { isSemanticCheckpointMeasurement, semanticCompactionReplacementSlots } from "./semantic-compaction-replacement-fixture.js";

type Scenario = "malformed" | "fixed_floor" | "aborted" | "no_progress" | "consumer_degraded" | "estimated_response" | "secondary_exceeded" | "lost_measurement" | "gained_measurement";
const rescueKind = "runtime_semantic_compaction_digest_repair_v1";
const limit = 9600;
const initialCounts = [10_322, 10_023, 9878];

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
  const held = priorSources.map(({ sourceRef, sourceFingerprint }, i) => ({ sourceRef, sourceFingerprint, digest: fact(i) }));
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
  const expectedDigests = [...held, ...newResults.map(source => ({
    sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: fact(allSources.indexOf(source)),
  }))];
  const standalone: number[] = [];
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
      const digest = checkpoint.coveredSources[6]!.digest;
      if (mode === "secondary_exceeded") inputTokens = 11_000 + digest.length;
      else if (mode === "gained_measurement") inputTokens = 1200;
      else inputTokens = digest === "." ? 1400 : digest === fact(6) ? 7201 : 7200;
      if (checkpoint.coveredSources.length === 17) responseCounts.push(inputTokens);
    } else if (isSemanticCheckpointMeasurement(messages) && checkpoint) {
      const rows = checkpoint.coveredSources;
      if (rows.length === 17) {
        const length = rows[6]!.digest.length;
        inputTokens = (mode === "secondary_exceeded" ? 5000 : 8000) + length;
        if (mode === "fixed_floor") inputTokens = Math.max(inputTokens, limit + 1);
        if (mode === "no_progress" && rescues.length && length > 1) inputTokens = initialCounts[2]!;
        if (mode === "lost_measurement" && rescues.length && rows[6]!.digest === fact(6)) {
          lostMeasurement = true;
          return undefined;
        }
        if (mode === "aborted" && rescues.length && rows[6]!.digest === fact(6)) abort.abort(cancelled);
        standalone.push(inputTokens);
      } else inputTokens = rows.length === 16 ? 9263 : 8500;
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
    if (e.kind === rescueKind) {
      expect(fresh).toHaveLength(1);
      const slot = Number(fresh[0]!.sourceKey.replace("source_", ""));
      expect(fresh[0]!.sourceRef).toBe(inventory[slot]!.sourceRef);
      expect(fresh[0]!.content).toContain(`observation-${Math.floor(slot / 2)}.txt`);
      rescues.push(fresh[0]!.sourceRef);
      return { text: JSON.stringify({ [fresh[0]!.sourceKey]: fact(slot) }), meta: {} };
    }
    folds.push(fresh.map(source => source.sourceRef));
    expect(fresh).toHaveLength(1);
    const replacement = { ...semanticCompactionReplacementSlots(e, ref => fact(allSources.findIndex(s => s.sourceRef === ref))) };
    if (e.previousSourceDigests?.length === 16) {
      const tokens = initialCounts[attempts++]!;
      replacement.source_6 = fact(6).padEnd(tokens - 8000, " Repeated observation.");
      if (mode === "malformed" && attempts === 3) delete replacement.source_16;
    } else {
      expect(e.previousSourceDigests).toHaveLength(17);
      expect(e.previousContinuation).toEqual(continuation);
      survivor = e.previousSourceDigests![6]!.digest;
    }
    return { text: JSON.stringify({ sourceDigests: replacement, continuation }), meta: {} };
  });
  return { run: () => runExecutionAgentDecision(request, options()), prior, store, scopeId, inventory, expectedDigests, fact,
    cancelled, folds, rescues, standalone, fullDecision, responseCounts, continuation, invoke: f.invoke, survivor: () => survivor, lostMeasurement: () => lostMeasurement,
    decisionCheckpoint: () => checkpointOnWire(f.invoke.mock.calls.find(([call]) => call.modelStep === "execution.decision")![0].messages as readonly ChatMessage[]) };
}

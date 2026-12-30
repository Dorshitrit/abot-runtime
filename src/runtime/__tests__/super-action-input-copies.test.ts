import { expect, test } from "vitest";
import { referenceRepeatedActionInputs } from "../context/super-action-input-copies.js";

const text = 'A multi-line description.\n  "Exact" spacing and accents: é.\n'.repeat(10);
const callId = "call-2";
const capabilityId = "fixture.submit";
function makeRow(attempt: number, controls: Record<string, unknown>, outcome = "succeeded") {
  const executionId = "capability-execution-" + attempt;
  return {
    executionId, callId, capabilityId, invocationAttempt: attempt, outcome,
    acceptedAction: { executionId, capabilityId, workingDirectory: null, controls },
    adapterResult: { status: "executed", result: { content: "Outcome " + attempt } },
  };
}

const failed = makeRow(1, { description: text, version: 1, mode: "edit" }, "failed");
const success = makeRow(2, { description: text, version: 2, mode: "edit" });

test("a visible successful attempt references identical fields without losing distinct evidence or changing storage", () => {
  const first = { ...failed, appliedFileWrites: { paths: ["partial.txt"] } };
  const second = { ...success, appliedFileWrites: { paths: ["final.txt"] } };
  const packet = { results: [first, second] };
  const saved = structuredClone(packet);
  const visible = referenceRepeatedActionInputs(packet, callId, () => true);
  expect(visible).toEqual({ results: [first, {
    ...second, acceptedAction: {
      ...second.acceptedAction, controls: { version: 2 },
      unchangedControlsFrom: { executionId: failed.executionId, fields: ["description", "mode"] },
    },
  }] });
  expect(packet).toEqual(saved);
  expect(JSON.stringify(visible).length).toBeLessThan(JSON.stringify(packet).length);
  expect(referenceRepeatedActionInputs(visible, callId, () => true)).toBe(visible);
});

test("no reference to a hidden, unauthenticated, denied, parallel or unrelated action", () => {
  for (const results of [
    [success], [success, failed],
    [{ ...failed, summaryProjection: "superseded_target_evidence" }, success],
    [{ ...failed, callId: "another" }, success],
    [failed, { ...success, callId: "another" }],
    [failed, { ...success, invocationAttempt: failed.invocationAttempt }],
    [failed, { ...success, acceptedAction: failed.acceptedAction }],
    [failed, { ...success, outcome: "failed" }],
    [failed, { ...success, adapterResult: { status: "denied" } }],
    [{ ...failed, adapterResult: { status: "denied" } }, success],
    [failed, { ...success, capabilityId: "other", acceptedAction: { ...success.acceptedAction, capabilityId: "other" } }],
    [{ ...failed, outcome: "succeeded" }, success],
  ]) {
    const packet = { results, semanticCheckpoint: { coveredResults: [failed] } };
    expect(referenceRepeatedActionInputs(packet, callId, () => true)).toBe(packet);
  }
  const packet = { results: [failed, success] };
  for (const hidden of packet.results)
    expect(referenceRepeatedActionInputs(packet, callId, row => row !== hidden)).toBe(packet);
});

test("keep distinct text, different fields and small inputs where a reference would be larger", () => {
  for (const controls of [
    { description: text.trimEnd() }, { description: text.normalize("NFD") }, { note: text },
    { description: text + " " }, { mode: "edit" },
  ]) {
    const packet = { results: [failed, makeRow(2, controls)] };
    expect(referenceRepeatedActionInputs(packet, callId, () => true)).toBe(packet);
  }
});

test("a second failure remains complete for repair and anchors the later success", () => {
  const retry = makeRow(2, { description: text + "!", version: 2 }, "failed");
  const last = makeRow(3, { description: text + "!", version: 3 });
  const packet = { results: [failed, retry, last] };
  const visible = referenceRepeatedActionInputs(packet, callId, () => true);
  expect(visible).toMatchObject({ results: [failed, retry, { acceptedAction: {
    controls: { version: 3 }, unchangedControlsFrom: { executionId: retry.executionId, fields: ["description"] },
  } }] });
  expect(visible).not.toHaveProperty("results.2.acceptedAction.controls.description");
});

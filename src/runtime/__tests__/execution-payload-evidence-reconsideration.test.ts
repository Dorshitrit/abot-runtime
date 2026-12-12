import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { PayloadEvidenceRequiredError } from "../capabilities/payload-evidence-required.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { createFilePayloadOutputProtocol, parseFilePayloadOutput } from "../request/execution-file-payload/output.js";
import type { RoleCapabilityExecution } from "../orchestration/role-calls/index.js";
import { pendingPayloadEvidence } from "../steps/execution-agent/payload-evidence-reconsideration.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { runRequestRunner } from "../request/runner.js";
import { fileHandoffFixture, toolSelection, type HandoffModelInput } from "./support/execution-file-handoff-fixture.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const need = "Inspect the existing card styles before adding the requested control.";
const prompt = (decision: unknown) => ({ text: JSON.stringify({ decision }), meta: {} });

function nativeResult(input: HandoffModelInput, capabilityId: string) {
  return (input.messages as ChatMessage[]).filter(message => message.role === "tool")
    .map(message => JSON.parse(message.content).result).reverse().find(result => result.capabilityId === capabilityId);
}
function missingEvidence(input: HandoffModelInput) {
  const assignment = (input.messages as ChatMessage[]).find(message =>
    message.content.startsWith('{"kind":"execution_file_assignment_v1"'));
  const { evidencePrefix, suffix } = JSON.parse(assignment!.content).outputProtocol;
  return evidencePrefix + need + suffix;
}

test.each(["resolved", "unavailable", "declined"] as const)(
  "EA handles a pre-execution author rejection according to its typed cause (%s)", async outcome => {
    const f = await fileHandoffFixture();
    const file = join(f.root, "target.txt");
    let decisions = 0;
    let authors = 0;
    let reconsiderations = 0;
    let selectedRange = "";
    const edit = () => prompt({ action: "invoke_capability", capabilityId: "edit_text",
      operationObjective: "Update the existing control while preserving its card styling.",
      selectionControls: { path: "target.txt", range_ref: selectedRange } });
    try {
      await writeFile(file, "Original control.\n");
      await writeFile(join(f.root, "styles.txt"), "Style evidence: visible outline.\n");
      f.invoke.mockImplementation(async input => {
        const messages = input.messages as ChatMessage[];
        if (input.modelStep === "execution.file_payload.raw") {
          authors++;
          if (authors === 1) {
            const text = outcome === "declined" ? filePayloadOutput(input.messages, need, "abort") : missingEvidence(input);
            return { text, meta: {} };
          }
          expect(JSON.stringify(messages)).toContain("Style evidence: visible outline.");
          return { text: "Updated control with visible outline.\n", meta: {} };
        }
        if (input.modelStep === "execution.response") return { text: outcome === "declined" ? "The author declined." : "Completed.", meta: {} };
        if (input.modelStep !== "execution.decision") throw new Error(`unexpected model step ${input.modelStep}`);
        decisions++;
        if (decisions === 1) return prompt({ action: "search_tools", query: "read edit text" });
        if (decisions === 2) return prompt({ ...toolSelection("target.txt"), keepToolIds: ["edit_text"], workingDirectory: null });
        if (decisions === 3) {
          selectedRange = nativeResult(input, "read_text").adapterResult.result.data.range_ref;
          return edit();
        }
        if (decisions === 4) {
          const result = nativeResult(input, "edit_text");
          expect(result).toMatchObject({ outcome: "failed", observedEffect: "none", adapterResult: {
            stage: "before_external_execution", code: outcome === "declined" ? "payload_author_declined" : "payload_author_evidence_required",
            ...(outcome === "declined" ? {} : { evidenceSteeringVersion: 0 }),
          } });
          expect(await readFile(file, "utf8")).toBe("Original control.\n");
          return prompt({ action: "respond" });
        }
        const requirement = messages.find(message => message.content.startsWith('{"kind":"runtime_payload_evidence_requirement_v1"'));
        if (requirement) {
          reconsiderations++;
          expect(JSON.parse(requirement.content)).toMatchObject({
            origins: [{ reportedNeed: need, executionId: nativeResult(input, "edit_text").executionId }], steeringVersion: 0,
          });
          return outcome === "resolved" ? prompt(toolSelection("styles.txt")) : prompt({ action: "respond" });
        }
        if (decisions === 6) {
          expect(nativeResult(input, "read_text").adapterResult.result.data.path).toBe("styles.txt");
          return edit();
        }
        return prompt({ action: "respond" });
      });
      const result = await runRequestRunner(f.request);
      expect(reconsiderations).toBe(outcome === "declined" ? 0 : 1);
      expect(authors).toBe(outcome === "resolved" ? 2 : 1);
      expect(decisions).toBe({ resolved: 7, unavailable: 5, declined: 4 }[outcome]);
      expect(await readFile(file, "utf8")).toBe(outcome === "resolved" ? "Updated control with visible outline.\n" : "Original control.\n");
      if (outcome === "unavailable") {
        expect(result.disposition).toBe("blocked");
        expect(result.output).toContain(need);
      }
    } finally {
      await f.dispose();
    }
  },
);

test("the one extra decision is tied to the exact controls, current steering, and failed preparations in a batch", async () => {
  const f = await createControlsEvidenceFixture();
  await f.addResult("earlier observation");
  const head = f.ledger.current();
  const call = { ...activeEvidenceCall(head), activationCount: 4 };
  const receipt = { kind: "runtime_capability_rejection_v1" as const, authority: "runtime" as const, status: "rejected" as const,
    stage: "before_external_execution" as const, code: "payload_author_evidence_required", evidenceSteeringVersion: 1, message: need };
  const origin: RoleCapabilityExecution = { ...head.state.capabilityExecutions[0]!,
    declaredEffect: "mixed", observedEffect: "none", outcome: "failed", exactResult: receipt,
    capabilityId: "update", controlsJson: '{"target":"a","setting":2}', invocationAttempt: 1 };
  const repeated = { ...origin, controlsJson: '{"setting":2,"target":"a"}', invocationAttempt: 3, executionId: "second-a" };
  const secondTarget = { ...repeated, controlsJson: '{"target":"b","setting":2}', executionId: "first-b" };
  const unrelatedSuccess = { ...repeated, controlsJson: '{"target":"c"}', executionId: "other-success", outcome: "succeeded" as const };
  const project = (rows: RoleCapabilityExecution[], version = 1) =>
    pendingPayloadEvidence({ ...head, state: { ...head.state, capabilityExecutions: rows } }, call, version);
  expect(project([origin, repeated])).toMatchObject({ mayReconsider: false, origins: [{ executionId: "second-a" }] });
  expect(project([origin, repeated, secondTarget, unrelatedSuccess])).toMatchObject({
    mayReconsider: true, origins: [{ executionId: "second-a" }, { executionId: "first-b" }],
  });
  expect(project([origin, secondTarget], 2)).toBeUndefined();
  expect(project([{ ...secondTarget, callId: "foreign" }])).toBeUndefined();
  expect(project([{ ...secondTarget, declaredEffect: "observation" }])).toBeUndefined();
  expect(project([{ ...secondTarget, observedEffect: "indeterminate" }])).toBeUndefined();
  expect(project([{ ...secondTarget, invocationAttempt: 2 }])).toBeUndefined();
  expect(project([{ ...secondTarget, exactResult: { ...receipt, code: "approval_denied" } }])).toBeUndefined();
});

test("only a complete author-bound evidence frame and a valid steering receipt are recoverable", () => {
  const protocol = createFilePayloadOutputProtocol();
  const frame = protocol.evidencePrefix + need + protocol.suffix;
  expect(() => parseFilePayloadOutput(frame, protocol)).toThrow(PayloadEvidenceRequiredError);
  for (const invalid of [protocol.evidencePrefix + protocol.suffix, frame + "unframed file content",
    createFilePayloadOutputProtocol().evidencePrefix + need + protocol.suffix,
    protocol.evidencePrefix + "w".repeat(1025) + protocol.suffix]) {
    expect(() => parseFilePayloadOutput(invalid, protocol)).toThrow("payload_model_output_invalid");
  }
  const exact = { kind: "runtime_capability_rejection_v1", authority: "runtime", status: "rejected",
    stage: "before_external_execution", code: "payload_author_evidence_required", message: need };
  expect(normalizeCapabilityAdapterResult({ ...exact, evidenceSteeringVersion: 0 }).ok).toBe(true);
  for (const invalid of [{ evidenceSteeringVersion: -1 }, { evidenceSteeringVersion: 1.5 },
    { evidenceSteeringVersion: 0, code: "approval_denied" }]) {
    expect(normalizeCapabilityAdapterResult({ ...exact, ...invalid }).ok).toBe(false);
  }
});

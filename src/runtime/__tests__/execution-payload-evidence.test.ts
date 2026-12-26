import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { PayloadEvidenceRequiredError } from "../capabilities/payload-evidence-required.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { createFilePayloadOutputProtocol, parseFilePayloadOutput } from "../request/execution-file-payload/output.js";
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

test.each(["resolved", "blocked", "declined"] as const)(
  "EA chooses how to handle a pre-execution author rejection (%s)", async outcome => {
    const f = await fileHandoffFixture();
    const file = join(f.root, "target.txt");
    let decisions = 0;
    let authors = 0;
    const blocker = "The requested style source is unavailable, so I left the file unchanged.";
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
            const text = filePayloadOutput(input.messages, need, outcome === "declined" ? "abort" : "evidence");
            return { text, meta: {} };
          }
          expect(JSON.stringify(messages)).toContain("Style evidence: visible outline.");
          return { text: "Updated control with visible outline.\n", meta: {} };
        }
        if (input.modelStep === "execution.response") return { text: outcome === "declined" ? "The author declined." : "Completed.", meta: {} };
        if (input.modelStep !== "execution.decision") throw new Error(`unexpected model step ${input.modelStep}`);
        decisions++;
        if (decisions === 1) return prompt({ action: "search_tools", query: "read edit text" });
        if (decisions === 2) return prompt({ ...toolSelection("target.txt"), workingDirectory: null });
        if (decisions === 3) {
          selectedRange = nativeResult(input, "read_text").adapterResult.result.data.range_ref;
          return edit();
        }
        if (decisions === 4) {
          const result = nativeResult(input, "edit_text");
          expect(result).toMatchObject({ outcome: "failed", adapterResult: {
            stage: "before_external_execution", code: outcome === "declined" ? "payload_author_declined" : "payload_author_evidence_required",
            ...(outcome === "declined" ? {} : { evidenceSteeringVersion: 0 }),
          } });
          expect(await readFile(file, "utf8")).toBe("Original control.\n");
          if (outcome === "blocked") return prompt({ action: "blocked", response: blocker });
          return outcome === "resolved" ? prompt(toolSelection("styles.txt")) : prompt({ action: "respond" });
        }
        if (decisions === 5) {
          expect(nativeResult(input, "read_text").adapterResult.result.data.path).toBe("styles.txt");
          return edit();
        }
        return prompt({ action: "respond" });
      });
      const result = await runRequestRunner(f.request);
      expect(authors).toBe(outcome === "resolved" ? 2 : 1);
      expect(decisions).toBe(outcome === "resolved" ? 6 : 4);
      expect(await readFile(file, "utf8")).toBe(outcome === "resolved" ? "Updated control with visible outline.\n" : "Original control.\n");
      if (outcome === "blocked") {
        expect(result.disposition).toBe("blocked");
        expect(result.output).toBe(blocker);
      }
    } finally {
      await f.dispose();
    }
  },
);

test("only complete author-bound evidence frames and valid steering receipts are accepted", () => {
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

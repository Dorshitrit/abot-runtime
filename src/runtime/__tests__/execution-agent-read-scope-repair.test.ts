import { executionFileScopeFixture } from "./support/execution-file-handoff-fixture.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type WebSocket from "ws";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { handleRunRequest } from "../request/handler.js";
import { capsules, decision, messages } from "./support/filesystem-scope-integration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const range = { start_line: 10, end_line: 12 };
const first = { capabilityId: "read_text", selectionControls: { path: "first.txt", ...range } };
const second = { capabilityId: "read_text", selectionControls: { path: "second.txt", ...range } };
const unboundedSecond = { ...second, selectionControls: { path: "second.txt" } };
const single = { action: "invoke_capability", workingDirectory: ".", ...first };
const batch = { action: "invoke_capabilities", workingDirectory: ".", invocations: [first, second] };
const cases = [
  { name: "misspelled line range",
    invalid: { ...single, selectionControls: { path: "first.txt", startLine: 10, endLine: 12 } },
    valid: single, hint: ["startLine", "start_line", "end_line"] },
  { name: "line range beside a single invocation's controls",
    invalid: { ...single, selectionControls: { path: "first.txt" }, ...range },
    valid: single, hint: ["start_line", "selectionControls"] },
  { name: "line range on the batch",
    invalid: { ...batch, invocations: [first, unboundedSecond], ...range },
    valid: batch, hint: ["start_line", "invocations", "selectionControls"] },
  { name: "line range misplaced in the second batch entry",
    invalid: { ...batch, invocations: [first, { ...unboundedSecond, ...range }] },
    valid: batch, hint: ["start_line", "invocations.1.selectionControls"] },
];

describe.each(["standard", "stable"] as const)("%s EA decision repair", wire => {
  test.each(cases)("$name must be corrected before any read", async ({ invalid, valid, hint }) => {
    const fixture = await executionFileScopeFixture(64_000, ["read_text"]);
    try {
      const files = "invocations" in valid ? ["first.txt", "second.txt"] : ["first.txt"];
      const contents = files.map(file => Array.from({ length: 30 }, (_, i) => `${file} line ${i + 1}`));
      await Promise.all(files.map((file, i) => writeFile(join(fixture.config.paths.agentWorkDir, file), contents[i]!.join("\n"))));
      if (wire === "stable") fixture.config.models!.profiles!.scripted!.options = { prompt_cache_options: { mode: "implicit" } };
      const completedReads = () => fixture.events.filter(event => event.name === "tool.completed" && event.tool === "read_text");
      let readsBeforeRepair: number | undefined;
      let repairHint: string | undefined;
      const scripted = fixture.script([
        { step: "execution.decision", output: decision({ action: "search_tools", query: "read_text" }) },
        { step: "execution.decision", output: decision(invalid) },
        { step: "execution.decision", output: input => {
          readsBeforeRepair = completedReads().length;
          repairHint = messages(input).find(message => message.content.includes("Repair attempt:"))?.content;
          return decision(valid);
        } },
        { step: "execution.decision", output: decision({ action: "respond" }) },
        { step: "execution.response", output: "Read the requested lines." },
      ]);
      await handleRunRequest(
        { send: (data: string) => fixture.events.push(JSON.parse(data)) } as unknown as WebSocket,
        { type: "run_request", requestId: "scoped-file-read", sessionId: "filesystem-session",
          input: `Read lines 10–12 of ${files.join(" and ")}.`, agentMode: "reasoning", toolPermissionMode: "full_access",
          modelPreference: { profileId: "scripted", scope: "all" } },
        { runtimeConfig: fixture.config, sessionStore: fixture.sessions, toolRegistry: fixture.registry, modelGatewayClient: scripted.model },
      );
      scripted.assertComplete();
      const firstOffer = scripted.invoke.mock.calls[1]![0];
      expect(capsules(firstOffer, "runtime_execution_decision_contract_v1")).toHaveLength(wire === "stable" ? 1 : 0);
      expect(readsBeforeRepair).toBe(0);
      for (const field of hint) expect(repairHint).toContain(field);
      const reads = completedReads();
      expect(reads).toHaveLength(files.length);
      for (const lines of contents) {
        expect(reads).toContainEqual(expect.objectContaining({ ok: true, meta: expect.objectContaining({
          startLine: 10, endLine: 12, totalLines: 30, complete: false, truncated: false,
          outputPreview: lines.slice(9, 12).join("\n") + "\n",
        }) }));
      }
    } finally {
      await fixture.close();
    }
  });
});

import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ToolApprovalController } from "../ports.js";
import { createExecApprovalFixture } from "./support/exec-sensitive-approval-fixture.js";
import { runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(async () => {
  await disposeCompositionFixtures();
  resetDebugLoggerConfig();
});

test.each([
  { step: "worker.decision", approved: true },
  { step: "worker.decision", approved: false },
  { step: "capability.controls", approved: true },
  { step: "capability.controls", approved: false },
])(
  "SUPER repairs a failed EXEC in $step under a fresh ASK decision (approved=$approved)",
  async ({ step, approved }) => {
    const fixture = await createExecApprovalFixture();
    const directory = join(fixture.config.paths.agentWorkDir, "reports");
    await mkdir(directory);
    const target = join(directory, "brief.md");
    const body = "  Preserve the exact contents of this report.  ".repeat(100);
    const command = `node -e "require('node:fs').writeFileSync('reports/brief.md','${body}')"`;
    const original = { command, cwd: "reports" };
    const corrected = { command, cwd: "." };
    const requestToolApproval = vi.fn<ToolApprovalController["requestToolApproval"]>()
      .mockResolvedValueOnce({ approved: true })
      .mockResolvedValueOnce({ approved, reason: approved ? undefined : "Owner denied the correction." });
    const direct = step === "worker.decision";
    const run = fixture.start({
      policy: "supervisor-worker-v1", mode: "ask", commandCount: direct ? 1 : 2,
      approval: { requestToolApproval },
    });
    const repair = {
      action: "repair_capability", executionId: "capability-execution-1", changes: { cwd: "." },
    };
    const script = run.model.invoke.getMockImplementation()!;
    let workerTurns = 0;
    let refinements = 0;
    run.model.invoke.mockImplementation(async input => {
      if (direct && input.modelStep === "worker.decision" && ++workerTurns === 2) {
        return workerFusedReply(input, repair, "The write failed inside reports.", "Write from the project root.");
      }
      if (input.modelStep !== "capability.controls") return script(input);
      const decision = ++refinements === 1 ? { action: "invoke_capability", controls: original } : repair;
      return { text: JSON.stringify({ decision }), meta: {} };
    });
    await run.pending;

    const inputs = run.model.invoke.mock.calls.map(([input]) => input);
    const controls = inputs.filter(input => input.modelStep === "capability.controls");
    const workers = inputs.filter(input => input.modelStep === "worker.decision");
    expect(controls).toHaveLength(direct ? 1 : 2);
    expect(workers).toHaveLength(3);
    expect(JSON.stringify(controls[0]!.format)).not.toContain('"repair_capability"');
    expect(JSON.stringify(workers[0]!.format)).not.toContain('"repair_capability"');
    for (const input of direct ? [workers[1]!] : [workers[1]!, controls[1]!]) {
      const patches: unknown[] = [];
      JSON.stringify(input.format, (key, value) => {
        if (key === "changes") patches.push(value);
        return value;
      });
      expect(patches).toEqual([{
        type: "object", additionalProperties: false, required: ["cwd"],
        properties: { cwd: { type: "string", minLength: 1, maxLength: 4096 } },
      }]);
    }
    const failure = runtimeCapsule(workers[1]!.messages, "runtime_request_tool_results_v1");
    expect(failure?.results).toMatchObject([{
      executionId: repair.executionId, outcome: "failed", acceptedAction: { controls: original },
      repairAvailable: true, reusableFields: expect.arrayContaining(["command", "cwd"]),
    }]);
    expect(failure?.results).not.toHaveProperty("0.acceptedAction.unchangedControlsFrom");
    expect(requestToolApproval.mock.calls.map(([request]) => request.call)).toEqual([
      { tool: "exec", params: original }, { tool: "exec", params: corrected },
    ]);
    expect(fixture.execute).toHaveBeenCalledTimes(approved ? 2 : 1);
    function expectRepairEvidence(results: unknown, consumer: string) {
      expect(results, consumer).toMatchObject([
        {
          executionId: repair.executionId, outcome: "failed", acceptedAction: { controls: original },
          adapterResult: { result: { exitCode: 1, errorCode: "non_zero_exit" } },
        },
        {
          executionId: "capability-execution-2", outcome: approved ? "succeeded" : "failed",
          ...(approved ? { adapterResult: { result: { exitCode: 0 } } } : {}),
        },
      ]);
      expect(results, consumer).not.toHaveProperty("0.acceptedAction.unchangedControlsFrom");
      if (approved) {
        expect(results, consumer).toHaveProperty("1.acceptedAction.controls", { cwd: corrected.cwd });
        expect(results, consumer).toHaveProperty("1.acceptedAction.unchangedControlsFrom", {
          executionId: repair.executionId, fields: ["command"],
        });
      } else {
        expect(results, consumer).toHaveProperty("1.acceptedAction.controls", corrected);
        expect(results, consumer).not.toHaveProperty("1.acceptedAction.unchangedControlsFrom");
      }
    }
    const evidence = runtimeCapsule(workers[2]!.messages, "runtime_request_tool_results_v1");
    expectRepairEvidence(evidence?.results, "worker.decision");
    for (const consumer of ["supervisor.decision", "supervisor.response"]) {
      const input = inputs.filter(item => item.modelStep === consumer).at(-1)!;
      const child = runtimeCapsule(input.messages, "runtime_child_result");
      const report = child?.evidence as { requestToolResults?: { results?: unknown } } | undefined;
      expectRepairEvidence(report?.requestToolResults?.results, consumer);
    }
    if (approved) {
      await expect(readFile(target, "utf8")).resolves.toBe(body);
    } else {
      await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
  15_000,
);

test.each([
  { command: `node -e "process.exit(0)"`, exitCode: 0, errorCode: "no_observable_result" },
  {
    command: `node -e "require('node:fs').appendFileSync('proof.txt','x'); process.exitCode=7"`,
    exitCode: 7, errorCode: "non_zero_exit",
  },
])("SUPER keeps $errorCode evidence without offering command reuse in either phase", async ({ command, exitCode, errorCode }) => {
  const fixture = await createExecApprovalFixture();
  const run = fixture.start({ policy: "supervisor-worker-v1", mode: "full_plus", commandCount: 2 });
  const script = run.model.invoke.getMockImplementation()!;
  let refinements = 0;
  run.model.invoke.mockImplementation(async input => {
    if (input.modelStep !== "capability.controls") return script(input);
    const controls = { command: ++refinements === 1 ? command : `node -e "console.log(require('node:fs').readdirSync('.'))"`, cwd: "." };
    return { text: JSON.stringify({ decision: { action: "invoke_capability", controls } }), meta: {} };
  });
  await run.pending;
  const inputs = run.model.invoke.mock.calls.map(([input]) => input);
  for (const step of ["worker.decision", "capability.controls"]) {
    const next = inputs.filter(input => input.modelStep === step)[1]!;
    expect(JSON.stringify(next.format)).not.toContain("repair_capability");
    expect(JSON.stringify(next.messages)).not.toContain('"repairAvailable":true');
  }
  const worker = inputs.filter(input => input.modelStep === "worker.decision")[1]!;
  const evidence = runtimeCapsule(worker.messages, "runtime_request_tool_results_v1");
  expect(evidence?.results).toMatchObject([{
    outcome: "failed", acceptedAction: { controls: { command } },
    adapterResult: { result: { exitCode, errorCode, data: { controlRepair: "unavailable" } } },
  }]);
  expect(fixture.execute).toHaveBeenCalledTimes(2);
  if (exitCode === 7) {
    await expect(readFile(join(fixture.config.paths.agentWorkDir, "proof.txt"), "utf8")).resolves.toBe("x");
  }
}, 15_000);

test.each([
  ["worker.decision", "worker.decision"],
  ["capability.controls", "capability.controls"],
  ["worker.decision", "capability.controls"],
] as const)(
  "SUPER withdraws unchanged cwd repairs across %s and %s and runs only the approved replacement",
  async (first, second) => {
    const fixture = await createExecApprovalFixture();
    const directory = join(fixture.config.paths.agentWorkDir, "reports");
    await mkdir(directory);
    const original = {
      command: `node -e "require('node:fs').appendFileSync('reports/brief.md','record')"`,
      cwd: "reports",
    };
    const corrected = {
      command: `node -e "require('node:fs').appendFileSync('brief.md','record')"`,
      cwd: original.cwd,
    };
    const requestToolApproval = vi.fn<ToolApprovalController["requestToolApproval"]>()
      .mockResolvedValueOnce({ approved: true })
      .mockResolvedValueOnce({ approved: true });
    const run = fixture.start({
      policy: "supervisor-worker-v1", mode: "ask", commands: [original, corrected],
      approval: { requestToolApproval },
    });
    const script = run.model.invoke.getMockImplementation()!;
    const repair = {
      action: "repair_capability", executionId: "capability-execution-1", changes: { cwd: original.cwd },
    };
    const pending = [first, second];
    let originalSubmitted = false;
    run.model.invoke.mockImplementation(async input => {
      if (!originalSubmitted) {
        if (input.modelStep === "capability.controls") originalSubmitted = true;
        return script(input);
      }
      if (input.modelStep !== pending[0]) return script(input);
      pending.shift();
      expect(JSON.stringify(input.format)).toContain('"repair_capability"');
      if (input.modelStep === "capability.controls") return { text: JSON.stringify({ decision: repair }), meta: {} };
      // The assessment changes, but the proposed repair and its source stay identical.
      return workerFusedReply(input, repair,
        pending.length ? "The target path failed." : "The report was not written.",
        "Write the report in the requested directory.");
    });
    await run.pending;
    expect(pending).toHaveLength(0);

    const inputs = run.model.invoke.mock.calls.map(([input]) => input);
    const prompts = (input: typeof inputs[number]) =>
      (input.messages as readonly ChatMessage[]).map(message => message.content).join("\n");
    const retries = inputs.filter(input => prompts(input).includes("worker_repair_unchanged"));
    expect(retries.map(input => input.modelStep)).toEqual([first, second]);
    const feedback = prompts(retries[0]!).split("\n").find(line => line.includes("worker_repair_unchanged"));
    expect(feedback).toMatch(/\bcwd\b/);
    const controls = inputs.filter(input => input.modelStep === "capability.controls");
    expect(controls).toHaveLength(2 + [first, second].filter(step => step === "capability.controls").length);
    const last = retries[1]!;
    const fresh = controls.at(-1)!;
    if (second === "worker.decision") expect(JSON.stringify(last.format)).toContain('"continue"');
    expect(JSON.stringify(fresh.format)).toContain('"invoke_capability"');
    for (const input of new Set([last, fresh])) {
      expect(JSON.stringify(input.format)).not.toContain('"repair_capability"');
      expect(prompts(input)).not.toMatch(/"repair_capability"|prefer repair_capability|"repairAvailable":true/);
      const evidence = runtimeCapsule(input.messages, "runtime_request_tool_results_v1");
      expect(evidence?.results).toMatchObject([{
        executionId: repair.executionId, outcome: "failed", acceptedAction: { controls: original },
        adapterResult: { result: { exitCode: 1, errorCode: "non_zero_exit" } },
      }]);
    }
    expect(requestToolApproval.mock.calls.map(([request]) => request.call)).toEqual([
      { tool: "exec", params: original }, { tool: "exec", params: corrected },
    ]);
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    await expect(readFile(join(directory, "brief.md"), "utf8")).resolves.toBe("record");
    const response = inputs.find(input => input.modelStep === "supervisor.response")!;
    const child = runtimeCapsule(response.messages, "runtime_child_result");
    expect(child?.evidence).toMatchObject({ requestToolResults: { results: [
      { executionId: repair.executionId, outcome: "failed" },
      { executionId: "capability-execution-2", outcome: "succeeded", adapterResult: { result: { exitCode: 0 } } },
    ] } });
  },
  15_000,
);

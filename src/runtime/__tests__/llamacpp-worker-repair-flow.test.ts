import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureModelIoTrace, resetModelIoTraceConfig } from "../../model-gateway/model-io-trace.js";
import { renderLlamaCppTemplate } from "../../model-gateway/providers/llamacpp/__tests__/render-template-fixture.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { SUPERVISOR_WORKER_V1_EXECUTION_POLICY } from "../request/role-executor-composition.js";
import { createWorkerCapabilityBinding } from "../orchestration/worker-capabilities/index.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { createGateway, modelPolicy } from "./support/llamacpp-gateway-fixture.js";
import { createTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { INVALID_OUTPUT_RUNNER_CONFIG } from "./support/root-invalid-output-fixture.js";
import { createSuperCompactionSourceFixture } from "./support/super-compaction-source.js";

beforeEach(() => { configureDebugLogger({ enabled: false }); configureModelIoTrace({ enabled: false }); });
afterEach(() => { vi.unstubAllGlobals(); resetDebugLoggerConfig(); resetModelIoTraceConfig(); });

test.each(["first-system-only", "all-roles"] as const)(
  "a Worker can repair an inconsistent assessment after a settled capability on %s", async template => {
    const base = await createSuperCompactionSourceFixture("worker-repair-with-evidence", "catalog.txt");
    const rejectedSummary = "Rejected candidate which must never become evidence.";
    const evidenceRefs = ["capability-execution-1"];
    const invalid = { remaining: "Read the missing range.", established: rejectedSummary, evidenceRefs };
    const corrected = { remaining: "", established: "Catalog observed.", evidenceRefs };
    const gateway = createGateway(template, [
      JSON.stringify({ decision: { assessment: invalid, selection: { action: "task_completed" } } }),
      JSON.stringify({ decision: { assessment: corrected, selection: { action: "task_completed" } } }),
    ]);
    const request = createTestRequestExecutionScope({
      ...base.request, runnerConfig: INVALID_OUTPUT_RUNNER_CONFIG, modelPolicy, modelGatewayClient: gateway.client,
      workerCapabilityProvider: base.request.workerCapabilities.provider,
    }, { executionPolicy: SUPERVISOR_WORKER_V1_EXECUTION_POLICY });
    const binding = Object.freeze({
      requestId: request.requestId, ledger: base.ledger, callId: base.call.callId,
      invocationAttempt: base.call.activationCount, capabilities: Object.freeze([]),
    });
    const decision = await runWorkerDecision(request, {
      call: base.call, requestToolResults: base.view, capabilitySource: { ledger: base.ledger, head: base.head, binding },
    });
    expect(decision.action).toBe("return_result");
    if (decision.action !== "return_result") throw new Error("Expected returned execution evidence");
    expect(JSON.parse(decision.result)).toMatchObject({ kind: "runtime_worker_execution_report_v1",
      assessment: { ...corrected, requiresExecution: false, authority: "accepted_model_judgment" },
      executionOutcomes: [{ executionId: "capability-execution-1", outcome: "succeeded" }] });
    expect(decision.result).toContain("Complete catalog evidence.");
    expect(base.ledger.current()).toBe(base.head);

    const sends = gateway.exchanges.filter(exchange => exchange.path === "/chat");
    expect(sends.map(exchange => exchange.request.modelStep)).toEqual(["worker.decision", "worker.decision"]);
    const [first, repair] = sends;
    const evidence = first!.request.messages.filter(message => message.role !== "system");
    expect(JSON.stringify(evidence)).toContain("Complete catalog evidence.");
    expect(repair!.request.messages.filter(message => message.role !== "system")).toEqual(evidence);
    const validatorCode = "worker_fused_decision_inconsistent";
    for (const exchange of [first!, repair!]) {
      const counted = gateway.exchanges.find(candidate =>
        candidate.path === "/input-tokens" && isDeepStrictEqual(candidate.request.messages, exchange.request.messages)
          && isDeepStrictEqual(candidate.request.format, exchange.request.format));
      const measured = counted?.upstream.find(hop => hop.path.endsWith("/input_tokens"))?.payload;
      const sent = exchange.upstream.find(hop => hop.path === "/v1/chat/completions")!.payload;
      expect(measured).toEqual(sent);
      const frames = renderLlamaCppTemplate(sent.messages, template);
      expect(frames).not.toContain(rejectedSummary);
      expect(frames.split(validatorCode).length - 1).toBe(exchange === repair ? 1 : 0);
      if (exchange === repair) {
        const guidance = sent.messages.find(message => message.content.includes(validatorCode))!;
        expect(guidance.role).toBe("system");
        expect(frames.indexOf(validatorCode)).toBeLessThan(frames.indexOf("<|start|>user<|message|>"));
      }
    }
  },
);

test.each(["first-system-only", "all-roles"] as const)(
  "llama.cpp receives the unchanged field, then only fresh actions, on %s", async template => {
    const descriptor = { ...STAGED_CAPABILITY, repairControlIds: ["maxItems"] };
    const base = await createWorkerControlsFixture([descriptor], undefined, 32_768);
    const { binding: first } = await base.openWorker();
    base.execute.mockResolvedValueOnce({
      outcome: "failed", summary: "Requested page too large.", failureOutcomeFingerprint: null,
    });
    await first.execute({
      capabilityId: descriptor.capabilityId, intent: "Observe catalog.", controls: { query: "catalog", maxItems: 12 },
    });
    const { ledger } = base;
    const head = ledger.current();
    const call = head.state.calls.at(-1)!;
    const requestToolResults = projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" });
    const executionId = requestToolResults.results[0]!.executionId;
    const repair = { action: "repair_capability", executionId, changes: { maxItems: 12 } };
    const reason = "No smaller page is available.";
    const reply = (selection: object, established: string) => JSON.stringify({ decision: {
      selection, assessment: { established, remaining: "Read the catalog.", evidenceRefs: [executionId] },
    } });
    const gateway = createGateway(template, [
      reply(repair, "First rejected assessment."), reply(repair, "Second rejected assessment."),
      reply({ action: "blocked", reason }, "Catalog unavailable."),
    ]);
    const request = createTestRequestExecutionScope({
      ...base.request, runnerConfig: INVALID_OUTPUT_RUNNER_CONFIG, modelPolicy, modelGatewayClient: gateway.client,
      workerCapabilityProvider: base.request.workerCapabilities.provider,
    }, { executionPolicy: SUPERVISOR_WORKER_V1_EXECUTION_POLICY });
    const binding = createWorkerCapabilityBinding({
      requestId: request.requestId, context: request.workerCapabilities.executionContext,
      call, ledger, adapters: [{ descriptor, execute: base.execute }],
    });
    const decision = await runWorkerDecision(request, {
      call, requestToolResults, capabilitySource: { ledger, head, binding }, capabilityResume: { ledger, head, executionId },
    });
    expect(decision).toEqual({ action: "return_failure", reason });
    expect(base.execute).toHaveBeenCalledTimes(1);
    const sends = gateway.exchanges.filter(exchange => exchange.path === "/chat");
    expect(sends).toHaveLength(3);
    for (const [index, exchange] of sends.entries()) {
      const sent = exchange.upstream.find(hop => hop.path === "/v1/chat/completions")!.payload;
      const counted = gateway.exchanges.some(candidate => candidate.path === "/input-tokens" &&
        candidate.upstream.some(hop => hop.path.endsWith("/input_tokens") && isDeepStrictEqual(hop.payload, sent)));
      expect(counted).toBe(true);
      const frames = renderLlamaCppTemplate(sent.messages, template);
      expect(frames).toContain('"maxItems":12');
      expect(frames).toContain("Requested page too large.");
      expect(frames).not.toContain("rejected assessment.");
      expect(JSON.stringify(exchange.request.format).includes('"repair_capability"')).toBe(index < 2);
      expect(frames.includes('"repairAvailable":true')).toBe(index < 2);
      if (index) {
        const feedback = frames.split("\n").find(line => line.includes("worker_repair_unchanged"));
        expect(feedback).toContain("maxItems");
      }
      if (index === 2) {
        expect(frames).not.toContain("repair_capability");
        expect(frames).toContain("blocked");
      }
    }
  },
);

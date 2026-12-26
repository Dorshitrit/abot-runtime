import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { MODEL_STEPS } from "../../shared/model-steps.js";
import {
  buildRequestToolResultsMessage,
  projectRequestToolResults,
  projectCurrentRequestToolResults,
} from "../context/request-tool-results.js";
import {
  createRoleCallLedger,
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_RESPONSE_MAX_LENGTH,
  ROLE_CALL_RESULT_MAX_LENGTH,
  type RoleCallLedger,
  type RoleCallLedgerHead,
} from "../orchestration/role-calls/index.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";

function createLedger(): RoleCallLedger {
  return createRoleCallLedger({
    requestId: "request-tool-results-test",
    policy: {
      limits: {
        maxDepth: 4,
        maxCalls: 8,
        maxCapabilityExecutions: 8,
        maxObjectiveChars: ROLE_CALL_OBJECTIVE_MAX_LENGTH,
        maxResultChars: ROLE_CALL_RESULT_MAX_LENGTH,
        maxResponseChars: ROLE_CALL_RESPONSE_MAX_LENGTH,
      },
    },
  });
}

async function commit(
  ledger: RoleCallLedger,
  command: unknown,
): Promise<RoleCallLedgerHead> {
  const result = await ledger.apply({
    expectedHead: ledger.current(),
    command: withTestExactResult(command),
  });
  expect(result).toMatchObject({ ok: true, status: "committed" });
  if (!result.ok) throw new Error(result.code);
  return result.head;
}

function withTestExactResult(command: unknown): unknown {
  if (
    typeof command !== "object" ||
    command === null ||
    Array.isArray(command)
  ) {
    return command;
  }
  const record = command as Record<string, unknown>;
  if (record.type !== "settle_capability_execution") return command;
  return {
    ...record,
    exactResult: record.exactResult ?? {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: record.outcome === "succeeded",
      payload: {
        outcome: record.outcome,
        content: record.content ?? record.summary,
        ...(typeof record.content === "string" ? { summary: record.summary } : {}),
      },
      ...(Array.isArray(record.references)
        ? { references: record.references }
        : {}),
    },
  };
}

beforeEach(() => {
  configureDebugLogger({ enabled: false });
});

afterEach(() => {
  resetDebugLoggerConfig();
});

describe("request tool results", () => {
  test("projects every settled result in canonical order across calls", async () => {
    const ledger = createLedger();
    await commit(ledger, { authority: "runtime", type: "create_root" });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Capture the first observation.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "begin_capability_execution",
      callId: "call-2",
      invocationAttempt: 1,
      capabilityId: "example.first",
      declaredEffect: "observation",
      intent: "Capture the first observation.",
      controlsJson: "{}",
    });
    await commit(ledger, {
      authority: "runtime",
      type: "settle_capability_execution",
      callId: "call-2",
      executionId: "capability-execution-1",
      outcome: "succeeded",
      summary: "The first observation.",
      references: [{ kind: "tool_target", target: "sandbox/result.txt" }],
    });
    await commit(ledger, {
      authority: "runtime",
      type: "return_child",
      callerCallId: "call-1",
      childCallId: "call-2",
      outcome: "completed",
      summary: "The first observation was captured.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Attempt the second observation.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "begin_capability_execution",
      callId: "call-3",
      invocationAttempt: 1,
      capabilityId: "example.second",
      declaredEffect: "observation",
      intent: "Capture the second observation.",
      controlsJson: "{}",
    });

    const whileRunning = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-3",
    });
    expect(whileRunning.results.map(({ executionId }) => executionId)).toEqual([
      "capability-execution-1",
    ]);

    await commit(ledger, {
      authority: "runtime",
      type: "settle_capability_execution",
      callId: "call-3",
      executionId: "capability-execution-2",
      outcome: "failed",
      summary: "The second observation failed.",
    });
    const view = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-3",
    });

    expect(view).toEqual({
      sourceRevision: ledger.current().revision,
      results: [
        {
          executionId: "capability-execution-1",
          callId: "call-2",
          invocationAttempt: 1,
          capabilityId: "example.first",
          declaredEffect: "observation",
          outcome: "succeeded",
          summary: "The first observation.",
          references: [{ kind: "tool_target", target: "sandbox/result.txt" }],
        },
        {
          executionId: "capability-execution-2",
          callId: "call-3",
          invocationAttempt: 1,
          capabilityId: "example.second",
          declaredEffect: "observation",
          outcome: "failed",
          adapterResult: {
            kind: "generic_capability_result_v1",
            authority: "capability_adapter",
            status: "executed",
            ok: false,
            payload: {
              outcome: "failed",
              content: "The second observation failed.",
            },
          },
        },
      ],
    });
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.results)).toBe(true);
    expect(view.results.every(Object.isFrozen)).toBe(true);

    const message = buildRequestToolResultsMessage(view);
    expect(Object.isFrozen(message)).toBe(true);
    expect(message.role).toBe("user");
    expect(JSON.parse(message.content)).toEqual({
      kind: "runtime_request_tool_results_v1",
      authority: "reference_data",
      sourceRevision: view.sourceRevision,
      results: view.results,
    });
  });

  test("projects complete content and exact structured evidence once to the producing Worker only", async () => {
    const ledger = createLedger();
    await commit(ledger, { authority: "runtime", type: "create_root" });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Capture one large observation.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "begin_capability_execution",
      callId: "call-2",
      invocationAttempt: 1,
      capabilityId: "example.large",
      declaredEffect: "observation",
      intent: "Capture the complete large observation.",
      controlsJson: "{}",
    });
    await commit(ledger, {
      authority: "runtime",
      type: "settle_capability_execution",
      callId: "call-2",
      executionId: "capability-execution-1",
      outcome: "succeeded",
      summary: "The complete result was supplied to its producing Worker.",
      content: "complete external result",
      exactResult: {
        kind: "registered_tool_execution_result_v1",
        authority: "registered_plugin",
        status: "executed",
        result: {
          ok: true,
          tool: "example.large",
          content: "complete external result",
          producedNewInformation: true,
          data: { records: [{ id: "record-1", visible: true }] },
        },
      },
    });

    const ownerView = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-2",
    });
    expect(ownerView.results[0]).not.toHaveProperty("content");
    expect(ownerView.results[0]?.adapterResult).toEqual({
      kind: "registered_tool_execution_result_v1",
      authority: "registered_plugin",
      status: "executed",
      result: {
        ok: true,
        tool: "example.large",
        content: "complete external result",
        producedNewInformation: true,
        data: { records: [{ id: "record-1", visible: true }] },
      },
    });
    const ownerMessage = JSON.parse(
      buildRequestToolResultsMessage(ownerView).content,
    ) as { results: readonly Record<string, unknown>[] };
    expect(ownerMessage.results[0]).not.toHaveProperty("content");
    expect(ownerMessage.results[0]?.adapterResult).toEqual(
      ownerView.results[0]?.adapterResult,
    );

    await commit(ledger, {
      authority: "runtime",
      type: "return_child",
      callerCallId: "call-1",
      childCallId: "call-2",
      outcome: "completed",
      summary: "The large observation was summarized for its caller.",
    });
    const callerView = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.SUPERVISOR_DECISION,
      callId: "call-1",
    });
    expect(callerView.results[0]).not.toHaveProperty("content");
    expect(callerView.results[0]).not.toHaveProperty("adapterResult");
    expect(callerView.results[0]?.summary).toBe(
      "The complete result was supplied to its producing Worker.",
    );
  });

  test("retains supplemental content when the exact adapter envelope does not contain the identical string", async () => {
    const ledger = createLedger();
    await commit(ledger, { authority: "runtime", type: "create_root" });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Capture one independently projected observation.",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "begin_capability_execution",
      callId: "call-2",
      invocationAttempt: 1,
      capabilityId: "example.independent",
      declaredEffect: "observation",
      intent: "Capture the independent observation.",
      controlsJson: "{}",
    });
    await commit(ledger, {
      authority: "runtime",
      type: "settle_capability_execution",
      callId: "call-2",
      executionId: "capability-execution-1",
      outcome: "succeeded",
      summary: "The observation completed.",
      content: "independent reference body",
      exactResult: {
        kind: "registered_tool_execution_result_v1",
        authority: "registered_plugin",
        status: "executed",
        result: {
          ok: true,
          tool: "example.independent",
          content: "different exact body",
          producedNewInformation: true,
        },
      },
    });

    const view = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-2",
    });
    const message = JSON.parse(
      buildRequestToolResultsMessage(view).content,
    ) as {
      results: readonly Record<string, unknown>[];
    };

    expect(message.results[0]?.assessment).toEqual({
      content: "independent reference body", summary: "The observation completed.",
    });
    expect(message.results[0]?.adapterResult).toEqual(
      view.results[0]?.adapterResult,
    );
  });

  test("keeps distinct results for the same target in ledger order", async () => {
    const ledger = createLedger();
    await commit(ledger, { authority: "runtime", type: "create_root" });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Update one existing artifact from current evidence.",
    });

    const settle = async (params: {
      capabilityId: string;
      declaredEffect: "observation" | "mutation";
      summary: string;
      target: string;
    }) => {
      const begun = await commit(ledger, {
        authority: "active_role",
        type: "begin_capability_execution",
        callId: "call-2",
        invocationAttempt:
          ledger.current().state.capabilityExecutions.length + 1,
        capabilityId: params.capabilityId,
        declaredEffect: params.declaredEffect,
        intent: params.summary,
        controlsJson: "{}",
      });
      const execution = begun.state.capabilityExecutions.at(-1)!;
      await commit(ledger, {
        authority: "runtime",
        type: "settle_capability_execution",
        callId: "call-2",
        executionId: execution.executionId,
        outcome: "succeeded",
        summary: params.summary,
        references: [{ kind: "tool_target", target: params.target }],
      });
      return execution.executionId;
    };

    const oldRead = await settle({
      capabilityId: "inspect_target",
      declaredEffect: "observation",
      summary: "old file body".repeat(100),
      target: "project/app.js",
    });
    const mutation = await settle({
      capabilityId: "edit_existing_file",
      declaredEffect: "mutation",
      summary: "The requested edit completed.",
      target: "project/app.js",
    });
    const currentRead = await settle({
      capabilityId: "inspect_target",
      declaredEffect: "observation",
      summary: "current file body".repeat(100),
      target: "project/app.js",
    });
    const otherRead = await settle({
      capabilityId: "inspect_target",
      declaredEffect: "observation",
      summary: "other current file body",
      target: "project/style.css",
    });

    const view = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-2",
    });

    expect(view.results.map(({ executionId }) => executionId)).toEqual([
      oldRead,
      mutation,
      currentRead,
      otherRead,
    ]);
    expect(view.results[0]).toMatchObject({
      executionId: oldRead,
      adapterResult: { payload: { content: "old file body".repeat(100) } },
    });
    expect(view.results[0]).not.toHaveProperty("summaryProjection");
    expect(view.results[1]!.adapterResult).toMatchObject({ payload: { content: "The requested edit completed." } });
    expect(view.results[2]!.adapterResult).toMatchObject({ payload: { content: expect.stringContaining("current file body") } });
    expect(view.results[3]!.adapterResult).toMatchObject({ payload: { content: "other current file body" } });
  });

  test("retains complementary observations and supersedes exact duplicates", async () => {
    const ledger = createLedger();
    await commit(ledger, { authority: "runtime", type: "create_root" });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Inspect complementary regions of one artifact.",
    });

    const settleObservation = async (
      controls: Readonly<Record<string, unknown>>,
      actionFingerprint: string,
      summary = "Read one bounded file window.",
    ) => {
      const begun = await commit(ledger, {
        authority: "active_role",
        type: "begin_capability_execution",
        callId: "call-2",
        invocationAttempt:
          ledger.current().state.capabilityExecutions.length + 1,
        capabilityId: "inspect_target",
        declaredEffect: "observation",
        intent: "Inspect one bounded file window.",
        controlsJson: JSON.stringify(controls),
        actionFingerprint,
      });
      const execution = begun.state.capabilityExecutions.at(-1)!;
      await commit(ledger, {
        authority: "runtime",
        type: "settle_capability_execution",
        callId: "call-2",
        executionId: execution.executionId,
        outcome: "succeeded",
        summary,
        references: [{ kind: "tool_target", target: "project/index.html" }],
      });
      return execution.executionId;
    };

    const firstRegion = Object.freeze({
      path: "project/index.html",
      startLine: 1,
      endLine: 120,
    });
    const secondRegion = Object.freeze({
      path: "project/index.html",
      startLine: 121,
      endLine: 124,
    });
    const firstFingerprint = `sha256:${"a".repeat(64)}`;
    const secondFingerprint = `sha256:${"b".repeat(64)}`;
    const firstExecution = await settleObservation(
      firstRegion,
      firstFingerprint,
    );
    const secondExecution = await settleObservation(
      secondRegion,
      secondFingerprint,
    );

    const complementaryView = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-2",
    });
    expect(complementaryView.results).toMatchObject([
      {
        executionId: firstExecution,
        acceptedAction: {
          capabilityId: "inspect_target",
          controls: firstRegion,
          workingDirectory: null,
        },
      },
      {
        executionId: secondExecution,
        acceptedAction: {
          capabilityId: "inspect_target",
          controls: secondRegion,
          workingDirectory: null,
        },
      },
    ]);
    expect(
      complementaryView.results.some(({ summaryProjection }) =>
        Boolean(summaryProjection),
      ),
    ).toBe(false);

    const duplicateExecution = await settleObservation(
      firstRegion,
      firstFingerprint,
    );
    const duplicateView = projectRequestToolResults({
      ledger,
      head: ledger.current(),
      modelStep: MODEL_STEPS.WORKER_DECISION,
      callId: "call-2",
    });
    expect(duplicateView.results[0]).toMatchObject({
      executionId: firstExecution,
      summaryProjection: "superseded_target_evidence",
      supersededByExecutionIds: [duplicateExecution],
    });
    expect(duplicateView.results[1]).toMatchObject({
      executionId: secondExecution,
      acceptedAction: { controls: secondRegion },
    });
    expect(duplicateView.results[2]).toMatchObject({
      executionId: duplicateExecution,
      acceptedAction: { controls: firstRegion },
    });
    expect(duplicateView.results[2]!.summaryProjection).toBeUndefined();
    expect(
      JSON.stringify(buildRequestToolResultsMessage(duplicateView)),
    ).not.toContain("Inspect one bounded file window.");

    const changed = await settleObservation(firstRegion, firstFingerprint, "New bytes for the same read.");
    const updated = projectRequestToolResults({
      ledger, head: ledger.current(), modelStep: MODEL_STEPS.WORKER_DECISION, callId: "call-2",
    });
    expect(updated.results.slice(-2)).toMatchObject([
      { executionId: duplicateExecution, adapterResult: { payload: { content: "Read one bounded file window." } } },
      { executionId: changed, adapterResult: { payload: { content: "New bytes for the same read." } } },
    ]);
  });

  test("identical accepted controls and previews do not collapse distinct plugin output or parallel peers", () => {
    function receipt(executionId: string, invocationAttempt: number, content: string) {
      return {
        executionId, invocationAttempt, callId: "call-1", capabilityId: "sample", outcome: "succeeded",
        acceptedAction: { executionId, capabilityId: "sample", controls: { path: "a" }, workingDirectory: "." },
        references: [{ kind: "tool_target", target: "a" }],
        adapterResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin",
          status: "executed", result: { ok: true, tool: "example", summary: "Same preview", content } },
      } as const;
    }
    const earlier = receipt("first", 1, "Earlier bytes");
    const peer = receipt("parallel", 1, "Earlier bytes");
    const later = receipt("second", 2, "Changed bytes");
    expect(projectCurrentRequestToolResults([earlier, peer, later])).toEqual([earlier, peer, later]);
    const duplicate = receipt("duplicate", 3, "Changed bytes");
    const result = projectCurrentRequestToolResults([earlier, later, duplicate]);
    expect(result[0]).toBe(earlier);
    expect(result[1]?.supersededByExecutionIds).toEqual(["duplicate"]);
    expect(result[2]).toBe(duplicate);
  });

  test("rejects a stale ledger head", async () => {
    const ledger = createLedger();
    const rooted = await commit(ledger, {
      authority: "runtime",
      type: "create_root",
    });
    await commit(ledger, {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Capture one observation.",
    });

    expect(() =>
      projectRequestToolResults({
        ledger,
        head: rooted,
        modelStep: MODEL_STEPS.SUPERVISOR_DECISION,
        callId: "call-1",
      }),
    ).toThrow("request_tool_results_head_stale");
  });
});

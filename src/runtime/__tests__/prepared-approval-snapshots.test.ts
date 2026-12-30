import { describe, expect, test, vi } from "vitest";
import { MODEL_STEPS } from "../../shared/model-steps.js";
import { buildRequestToolResultsMessage, projectRequestToolResults } from "../context/request-tool-results.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { projectWorkerAdapters } from "../adapters/registered-tool-worker-capabilities/execution.js";
import { createRoleCallLedger } from "../orchestration/role-calls/index.js";
import { captureRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import {
  createRoleCapabilityBinding,
  restoreCapabilityApprovalGroup,
  resumeCapabilityApprovalGroup,
  type PreparedApprovalGroup,
  type WorkerCapabilityDescriptor,
} from "../orchestration/worker-capabilities/index.js";
import type {
  RegisteredToolNormalInvocation,
  ToolCall,
  ToolExecutionResult,
} from "../../capabilities/tool-types.js";

function fixture(rejectSecond = false, mixedGroup = false, plugin = false) {
  const execute = vi.fn(async (call: ToolCall): Promise<ToolExecutionResult> => ({
    tool: call.tool,
    ok: true,
    content: "Exact output " + call.params.query,
    producedNewInformation: true,
  }));
  const normalize = vi.fn((call: ToolCall) => call);
  const onEvent = vi.fn();
  let sequence = 0;
  const registrations = ["first", "second", "third"].map(
    (name): RegisteredToolNormalInvocation => ({
      toolName: name,
      definition: {
        name,
        routingCapability: "semantic_lookup",
        ...(plugin ? { pluginName: "example" } : {
          executionEffect: mixedGroup && name === "third" ? "mixed" as const : "read_only" as const,
        }),
        params: { query: "string" },
      },
      contract: {
        version: 1,
        operations: [
          {
            operationId: name,
            summary: "Read an exact query.",
            ...(plugin ? {} : { effect: mixedGroup && name === "third" ? "mixed" as const : "read_only" as const }),
            approval: "request_policy",
            input: {
              type: "object",
              additionalProperties: false,
              properties: {
                query: { type: "string", minLength: 1, maxLength: 100 },
              },
              required: ["query"],
            },
          },
        ],
      },
      adapter: {
        normalizeCall: normalize,
        validateCall: () =>
          rejectSecond && name === "second"
            ? { error: "fixture_rejection" }
            : null,
        executionBinding: () => ({ identity: "fixed-host" }),
      },
    }),
  );
  const createExecutor = () =>
    createRegisteredToolNormalInvocationExecutor({
      registrations,
      toolRegistry: { execute },
      requestId: "prepared-group",
      abortSignal: new AbortController().signal,
      toolPermissionMode: "ask",
      nextApprovalId: () => "approval-" + ++sequence,
      onEvent,
    });
  const descriptors: WorkerCapabilityDescriptor[] = registrations.map(
    (registration) => ({
      capabilityId: registration.toolName,
      summary: "Read one exact query.",
      ...(plugin ? {} : {
        effect: registration.definition.executionEffect === "mixed" ? "mixed" as const : "observation" as const,
      }),
      controls: registration.contract.operations[0]!
        .input as WorkerCapabilityDescriptor["controls"],
    }),
  );
  const adapters = () =>
    projectWorkerAdapters({
      operationIds: descriptors.map((entry) => entry.capabilityId),
      descriptors,
      executor: createExecutor(),
      sharedState: {},
      diagnostic: {
        requestId: "prepared-group",
        operationIds: descriptors.map((entry) => entry.capabilityId),
      },
    });
  return { execute, normalize, onEvent, createExecutor, adapters };
}
async function openLedger() {
  const ledger = createRoleCallLedger({
    requestId: "prepared-group",
    policy: {
      limits: {
        maxDepth: 4,
        maxCalls: 8,
        maxCapabilityExecutions: 8,
        maxObjectiveChars: 8192,
        maxResultChars: 8192,
        maxResponseChars: 65536,
      },
    },
  });
  const root = await ledger.apply({
    expectedHead: ledger.current(),
    command: { authority: "runtime", type: "create_root" },
  });
  if (!root.ok) throw new Error("root");
  const opened = await ledger.apply({
    expectedHead: ledger.current(),
    command: {
      authority: "active_role",
      type: "open_child",
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Read three queries.",
    },
  });
  if (!opened.ok) throw new Error("child");
  return ledger;
}
async function parked(f: ReturnType<typeof fixture>, initialDecision = false, single = false) {
  const ledger = await openLedger();
  const binding = createRoleCapabilityBinding({
    requestId: "prepared-group",
    context: {},
    ledger,
    call: ledger.current().state.calls[1]!,
    adapters: f.adapters(),
    approvalGate: {
      resolve: async (group) => ({
        kind: "awaiting_approval" as const,
        ...(initialDecision
          ? {
              decisions: [
                {
                  approvalId: group.entries[0]!.approvalRequest!.approvalId,
                  actionFingerprint: group.entries[0]!.actionFingerprint,
                  decision: { approved: true },
                },
              ],
            }
          : {}),
      }),
    },
  });
  const invocations = ["first", "second", "third"].map((capabilityId) => ({
    capabilityId,
    intent: "Read exact input.",
    controls: { query: capabilityId + "-query" },
  }));
  const result = single ? await binding.execute(invocations[0]!) : await binding.executeBatch({ invocations });
  if (!("kind" in result) || result.kind !== "awaiting_approval")
    throw new Error("expected wait");
  const checkpoint = JSON.parse(
    JSON.stringify(captureRoleCallLedgerCheckpoint(ledger)),
  );
  return {
    group: JSON.parse(JSON.stringify(result.group)) as PreparedApprovalGroup,
    ledger: createRoleCallLedger({
      requestId: "prepared-group",
      policy: checkpoint.policy,
      checkpoint,
    }),
  };
}
function approve(group: PreparedApprovalGroup) {
  return group.entries
    .filter((entry) => entry.approvalRequest)
    .map((entry) => ({
      approvalId: entry.approvalRequest!.approvalId,
      actionFingerprint: entry.actionFingerprint,
      decision: { approved: true },
    }));
}

describe("prepared approval snapshots", () => {
  test("restores plugin calls independently and keeps the adapter status separate from its evidence", async () => {
    const f = fixture(false, false, true);
    const { ledger, group } = await parked(f);
    expect(group.entries).toHaveLength(3);
    expect(approve(group)).toHaveLength(3);
    f.execute.mockImplementation(async ({ tool }) => {
      if (tool === "first") return { tool, ok: true, content: "", producedNewInformation: false };
      if (tool === "second") return { tool, ok: true, exitCode: 1, content: "No matches", producedNewInformation: true };
      return { tool, ok: false, error: "partial", content: "Partially applied", producedNewInformation: true,
        data: { mutationEvidence: true } };
    });
    await resumeCapabilityApprovalGroup({ context: {}, ledger, group, adapters: f.adapters(), decisions: approve(group) });
    const entries = ledger.current().state.capabilityExecutions;
    expect(entries).toMatchObject([
      { outcome: "succeeded", exactResult: { result: { content: "" } } },
      { outcome: "succeeded", exactResult: { result: { exitCode: 1 } } },
      { outcome: "failed", exactResult: { result: { content: "Partially applied", data: { mutationEvidence: true } } } },
    ]);
    for (const entry of entries) expect(entry.declaredEffect).toBeUndefined();
    expect(f.execute).toHaveBeenCalledTimes(3);
  });

  test("accepts an existing approval for the same exact plugin action after removing legacy declarations", async () => {
    const { ledger, group } = await parked(fixture());
    const f = fixture(false, false, true);
    await resumeCapabilityApprovalGroup({ context: {}, ledger, group, adapters: f.adapters(), decisions: approve(group) });
    expect(f.execute.mock.calls.map(([call]) => call.params.query)).toEqual(["first-query", "second-query", "third-query"]);
  });

  test("resumes an old write approval when the target is already satisfied", async () => {
    const saved = await parked(fixture(), false, true);
    // Recreate the serialized declaration recorded by the previous plugin contract.
    const checkpoint = structuredClone(captureRoleCallLedgerCheckpoint(saved.ledger));
    Object.assign(checkpoint.state.capabilityExecutions[0]!, { declaredEffect: "mutation" });
    Object.assign(saved.group.entries[0]!, { declaredEffect: "mutation" });
    const ledger = createRoleCallLedger({ requestId: "prepared-group", policy: checkpoint.policy, checkpoint });
    const f = fixture(false, false, true);
    f.execute.mockResolvedValue({ tool: "first", ok: true, content: "Already satisfied",
      producedNewInformation: false, data: { stateAlreadySatisfied: true } });
    const before = ledger.current();
    const restored = await restoreCapabilityApprovalGroup({ context: {}, ledger, group: saved.group, adapters: f.adapters() });
    expect(ledger.current()).toBe(before);
    expect(f.execute).not.toHaveBeenCalled();
    await restored.execute(approve(saved.group));
    expect(f.execute).toHaveBeenCalledOnce();
    expect(ledger.current().state.calls[1]).toMatchObject({ status: "active", activationCount: 2 });
    const [receipt] = ledger.current().state.capabilityExecutions;
    expect(receipt).toMatchObject({ status: "settled", outcome: "succeeded",
      actionFingerprint: saved.group.entries[0]!.actionFingerprint });
    expect(receipt).not.toHaveProperty("declaredEffect");
    expect(before.state.capabilityExecutions[0]!.declaredEffect).toBe("mutation");
    expect(saved.group.entries[0]!.declaredEffect).toBe("mutation");
  });

  test("retires only the old plugin declarations in a group containing a native operation", async () => {
    const { group, ledger } = await parked(fixture(false, true));
    const plugin = fixture(false, false, true);
    const native = fixture(false, true);
    const adapters = [...plugin.adapters().slice(0, 2), native.adapters()[2]!];
    plugin.execute.mockImplementation(async ({ tool }) => tool === "first"
      ? { tool, ok: true, content: "", producedNewInformation: false }
      : { tool, ok: false, error: "partial", content: "Partially applied", producedNewInformation: true,
          data: { mutationEvidence: true } });
    await resumeCapabilityApprovalGroup({ context: {}, ledger, group, adapters, decisions: approve(group) });
    const receipts = ledger.current().state.capabilityExecutions;
    expect(receipts).toMatchObject([
      { outcome: "succeeded", exactResult: { result: { content: "" } } },
      { outcome: "failed", exactResult: { result: { content: "Partially applied", data: { mutationEvidence: true } } } },
      { outcome: "succeeded", declaredEffect: "mixed" },
    ]);
    expect(receipts.slice(0, 2).every(receipt => !("declaredEffect" in receipt))).toBe(true);
    expect(ledger.current().state.calls[1]).toMatchObject({ status: "active", activationCount: 2 });
    expect(plugin.execute).toHaveBeenCalledTimes(2);
    expect(native.execute).toHaveBeenCalledOnce();
  });

  test("rejects a substituted saved declaration or a changed native constraint before dispatch", async () => {
    const { group, ledger } = await parked(fixture(false, true));
    const f = fixture(false, false, true);
    const changed = structuredClone(group);
    Object.assign(changed.entries[1]!, { declaredEffect: "mutation" });
    await expect(restoreCapabilityApprovalGroup({ context: {}, ledger, group: changed, adapters: f.adapters() }))
      .rejects.toThrow("prepared_approval_execution_mismatch");
    const native = fixture();
    await expect(restoreCapabilityApprovalGroup({ context: {}, ledger, group, adapters: native.adapters() }))
      .rejects.toThrow("prepared_approval_execution_mismatch");
    expect(f.execute).not.toHaveBeenCalled();
    expect(native.execute).not.toHaveBeenCalled();
  });

  test("executes none of an approved group when one plugin operation has disappeared", async () => {
    const f = fixture(false, false, true);
    const { ledger, group } = await parked(f);
    await expect(resumeCapabilityApprovalGroup({
      context: {}, ledger, group, adapters: f.adapters().slice(0, 2), decisions: approve(group),
    })).rejects.toThrow("prepared_approval_execution_mismatch");
    expect(f.execute).not.toHaveBeenCalled();
  });

  test("rejects a different source operation before restoring a plugin invocation", async () => {
    const f = fixture(false, false, true);
    const { ledger, group } = await parked(f);
    (group.entries[0]!.snapshot as any).normal.source.operationId = "second";
    await expect(restoreCapabilityApprovalGroup({ context: {}, ledger, adapters: f.adapters(), group }))
      .rejects.toThrow("snapshot_incompatible");
    expect(f.execute).not.toHaveBeenCalled();
  });

  test.each([0, 1])("commits independent completions and preserves the exact process result (exit %i)", async (exitCode) => {
    const f = fixture(false, true);
    const { ledger, group } = await parked(f);
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    f.execute.mockImplementation(async ({ tool }) => {
      if (tool === "first") {
        await delayed;
        return { tool, ok: true, content: "First record", producedNewInformation: true };
      }
      if (tool === "second") return { tool, ok: false, content: "Not found", error: "missing", producedNewInformation: false };
      return { tool, ok: true, exitCode, content: "Command finished", stdout: "raw", stderr: "details",
        producedNewInformation: true, data: { mutationEvidence: true } };
    });
    const options = { context: {}, ledger, group, adapters: f.adapters(), decisions: approve(group) };
    const pending = resumeCapabilityApprovalGroup(options);
    try {
      await vi.waitFor(() => {
        expect(f.execute).toHaveBeenCalledTimes(3);
        expect(ledger.current().state.capabilityExecutions).toMatchObject([
          { status: "running" },
          { status: "settled", outcome: "failed", exactResult: { result: { error: "missing" } } },
          { status: "settled", outcome: "succeeded", declaredEffect: "mixed",
            exactResult: { result: { ok: true, exitCode, stdout: "raw", stderr: "details" } } },
        ]);
      });
      expect(ledger.current().state.calls[1]).toMatchObject({ status: "waiting_for_capability", activationCount: 1 });
      await expect(resumeCapabilityApprovalGroup(options)).rejects.toThrow("prepared_approval_group_mismatch");
    } finally {
      release();
      await pending;
    }
    expect(f.execute).toHaveBeenCalledTimes(3);
    expect(ledger.current().state.calls[1]).toMatchObject({ status: "active", activationCount: 2 });
    expect(ledger.current().state.capabilityExecutions.map(item => item.outcome)).toEqual(["succeeded", "failed", "succeeded"]);
    expect(ledger.current().state.capabilityExecutions.map(item => item.executionId)).toEqual(group.entries.map(item => item.executionId));
    const message = buildRequestToolResultsMessage(projectRequestToolResults({
      ledger, head: ledger.current(), callId: group.callId, modelStep: MODEL_STEPS.WORKER_DECISION,
    }));
    expect(JSON.parse(message.content).results).toMatchObject([
      { capabilityId: "first", adapterResult: { result: { ok: true, content: "First record" } } },
      { capabilityId: "second", adapterResult: { result: { ok: false, error: "missing" } } },
      { capabilityId: "third", adapterResult: { result: { ok: true, exitCode, stdout: "raw", stderr: "details" } } },
    ]);
  });

  test("a denied change cannot execute or cancel its approved siblings", async () => {
    const f = fixture(false, true);
    const { ledger, group } = await parked(f);
    const decisions = approve(group);
    decisions[2]!.decision.approved = false;
    await resumeCapabilityApprovalGroup({ context: {}, ledger, group, adapters: f.adapters(), decisions });
    expect(f.execute.mock.calls.map(([call]) => call.tool)).toEqual(["first", "second"]);
    expect(ledger.current().state.capabilityExecutions[2]).toMatchObject({
      outcome: "failed", exactResult: { code: "tool_approval_rejected" },
    });
  });

  test("cancellation drains admitted operations without losing a completed change", async () => {
    const f = fixture(false, true);
    const { ledger, group } = await parked(f);
    const abort = Object.assign(new Error("cancelled by caller"), { name: "AbortError" });
    const adapters = f.adapters().map(adapter => {
      const restore = adapter.restore!;
      return {
        ...adapter,
        async restore(...args: Parameters<typeof restore>) {
          const prepared = await restore(...args);
          if (!prepared || adapter.descriptor.capabilityId !== "first") return prepared;
          return { ...prepared, execute: async () => { throw abort; } };
        },
      };
    });
    f.execute.mockImplementation(async ({ tool }) => ({
      tool, ok: true, content: tool, producedNewInformation: true,
      ...(tool === "third" ? { data: { mutationEvidence: true } } : {}),
    }));
    await expect(resumeCapabilityApprovalGroup({
      context: {}, ledger, adapters, group, decisions: approve(group),
    })).rejects.toBe(abort);
    expect(ledger.current().state.capabilityExecutions).toMatchObject([
      { status: "settled", outcome: "failed" },
      { status: "settled", outcome: "succeeded" },
      { status: "settled", outcome: "succeeded" },
    ]);
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  test("hydrates an exact normal call without normalization or allocating a new approval", async () => {
    const f = fixture();
    const source = f.createExecutor();
    const prepared = await source.prepare({
      handle: source.operations[0]!.handle,
      controls: { query: "unchanged" },
    });
    if (prepared.status !== "prepared") throw new Error("prepare");
    expect(f.normalize).toHaveBeenCalledOnce();
    const saved = JSON.parse(JSON.stringify(prepared.snapshot));
    f.normalize.mockImplementation(() => {
      throw new Error("normalization must not run");
    });
    const restored = await f.createExecutor().restore(saved);
    if (restored.status !== "prepared") throw new Error("restore");
    expect(restored.approvalRequest).toEqual(prepared.approvalRequest);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.onEvent).not.toHaveBeenCalled();
    restored.applyApprovalDecision({
      approvalId: restored.approvalRequest!.approvalId,
      actionFingerprint: restored.actionFingerprint,
      decision: { approved: false },
    });
    await expect(restored.execute()).resolves.toMatchObject({
      status: "rejected",
      code: "tool_approval_rejected",
    });
    expect(f.execute).not.toHaveBeenCalled();
  });

  test("parks the entire admitted batch including preparation rejection and settles the same IDs", async () => {
    const f = fixture(true);
    const { ledger, group } = await parked(f, true);
    expect(group.initialDecisions).toHaveLength(1);
    expect(group.entries).toHaveLength(3);
    expect(group.entries[1]!.approvalRequest).toBeUndefined();
    expect(f.execute).not.toHaveBeenCalled();
    expect(
      f.onEvent.mock.calls.some(
        ([name]) =>
          name === "tool.approval.required" || name === "tool.started",
      ),
    ).toBe(false);
    const normalizationCount = f.normalize.mock.calls.length;
    f.normalize.mockImplementation(() => {
      throw new Error("preparation repeated");
    });
    const hydrated = await restoreCapabilityApprovalGroup({
      context: {},
      ledger,
      adapters: f.adapters(),
      group,
    });
    expect(f.normalize).toHaveBeenCalledTimes(normalizationCount);
    expect(f.execute).not.toHaveBeenCalled();
    await expect(hydrated.execute(approve(group).slice(0, 1))).rejects.toThrow(
      "decisions_incomplete",
    );
    expect(f.execute).not.toHaveBeenCalled();
    const result = await resumeCapabilityApprovalGroup({
      context: {},
      ledger,
      adapters: f.adapters(),
      group,
      decisions: approve(group),
    });
    expect(result.executionIds).toEqual(
      group.entries.map((entry) => entry.executionId),
    );
    expect(f.execute.mock.calls.map(([call]) => call.params.query)).toEqual([
      "first-query",
      "third-query",
    ]);
    expect(
      ledger.current().state.capabilityExecutions.map((entry) => entry.outcome),
    ).toEqual(["succeeded", "failed", "succeeded"]);
    expect(f.normalize).toHaveBeenCalledTimes(normalizationCount);
  });

  test("rejects substituted action identity or changed adapter contract before dispatch", async () => {
    const f = fixture();
    const { ledger, group } = await parked(f);
    const changed = structuredClone(group);
    (changed.entries[0]!.snapshot as any).normal.call.params.query =
      "different";
    await expect(
      restoreCapabilityApprovalGroup({
        context: {},
        ledger,
        adapters: f.adapters(),
        group: changed,
      }),
    ).rejects.toThrow("snapshot_incompatible");
    expect(f.execute).not.toHaveBeenCalled();
    const decisions = approve(group);
    decisions[0]!.actionFingerprint = "sha256:" + "0".repeat(64);
    await expect(
      resumeCapabilityApprovalGroup({
        context: {},
        ledger,
        adapters: f.adapters(),
        group,
        decisions,
      }),
    ).rejects.toThrow("decision_mismatch");
    expect(f.execute).not.toHaveBeenCalled();
  });
});

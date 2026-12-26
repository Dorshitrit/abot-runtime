import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseToolNormalInvocationContract } from "../../capabilities/normal-invocation/validator.js";
import { ABOT_RUNTIME_EXTENSION, type ToolOperationResultReference } from "../../plugin-sdk/index.js";
import { createRegisteredToolResultBudget } from "../adapters/registered-tool-normal-invocations/execution/result-budget.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";

const declaration: ToolOperationResultReference = {
  dataField: "process_id", consumerOperationId: "wait_for_process", inputParam: "process_id",
};
const pluginRoot = resolve("plugins/exec");

function manifest() {
  return JSON.parse(readFileSync(resolve(pluginRoot, "plugin.json"), "utf8"));
}

function declaredOperation(raw: ReturnType<typeof manifest>) {
  return raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.exec.operations.execute_command;
}

describe("legacy plugin resultReferences", () => {
  it("accepts older manifests without registering bindings or resolving consumers", () => {
    const raw = manifest();
    const current = parseAgentPluginManifest(raw, "exec");
    const operation = declaredOperation(raw);
    expect(operation).not.toHaveProperty("resultReferences");
    operation.resultReferences = [declaration, { ...declaration, consumerOperationId: "retired_consumer" }];
    const parsed = parseAgentPluginManifest(raw, "exec");
    expect(parsed).toStrictEqual(current);
    const [tool] = projectManifestRuntimeContract({
      manifest: parsed, pluginRoot, manifestPath: resolve(pluginRoot, "plugin.json"),
    }, ["exec"]).capabilities;
    const direct = parseToolNormalInvocationContract("exec", {
      version: 1, operations: [{ ...operation, operationId: "execute_command" }],
    });
    expect(tool.normalInvocation.operations[0]).not.toHaveProperty("resultReferences");
    expect(direct).toStrictEqual(tool.normalInvocation);
  });

  it.each([
    { invalid: null },
    { invalid: [] },
    { invalid: [{ ...declaration, dataField: "output.ticket" }] },
    { invalid: [{ ...declaration, dataField: "constructor" }] },
    { invalid: [{ ...declaration, consumerOperationId: "x y" }] },
    { invalid: [{ ...declaration, extra: "x" }] },
    { invalid: [declaration, { ...declaration, dataField: "another" }] },
    { invalid: Array.from({ length: 9 }, (_, i) => ({ ...declaration, inputParam: `param${i}` })) },
  ])("rejects malformed declarations at both registration boundaries %#", ({ invalid }) => {
    const raw = manifest();
    const operation = declaredOperation(raw);
    operation.resultReferences = invalid;
    expect(() => parseAgentPluginManifest(raw, "exec")).toThrow(/resultReferences/u);
    expect(() => parseToolNormalInvocationContract("exec", {
      version: 1, operations: [{ ...operation, operationId: "execute_command" }],
    })).toThrow(/resultReferences/u);
  });

  it("delivers the same ordinary result to the caller and the durable receipt after approval", async () => {
    const raw = manifest();
    declaredOperation(raw).resultReferences = [declaration];
    const [tool] = projectManifestRuntimeContract({
      manifest: parseAgentPluginManifest(raw, "exec"), pluginRoot, manifestPath: resolve(pluginRoot, "plugin.json"),
    }, ["exec"]).capabilities;
    const execute = vi.fn(async () => ({
      ok: true, tool: "exec", content: "process_id: job-42", data: { process_id: "job-42" },
      producedNewInformation: true,
    }));
    const toolRegistry = createConfiguredToolRegistry(undefined, [{ ...tool, implementation: execute }]);
    const afterEffect = vi.fn(async () => {});
    const executor = createRegisteredToolNormalInvocationExecutor({
      registrations: toolRegistry.listNormalInvocations!(),
      toolRegistry, requestId: "probe-request",
      abortSignal: new AbortController().signal, toolPermissionMode: "ask", nextApprovalId: () => "probe-approval",
      effectPersistence: { beforeEffect: async () => {}, afterEffect },
    });
    const pending = await executor.prepare({
      handle: executor.operations[0]!.handle, controls: { command: "probe", cwd: "." },
    });
    if (pending.status !== "prepared") throw new Error("expected_pending_approval");
    const restored = await executor.restore(pending.snapshot);
    if (restored.status !== "prepared" || !restored.approvalRequest) throw new Error("expected_restored_approval");
    expect(execute).not.toHaveBeenCalled();
    restored.applyApprovalDecision({ approvalId: restored.approvalRequest.approvalId,
      actionFingerprint: restored.actionFingerprint, decision: { approved: true } });
    const result = await restored.execute("approved-probe");
    if (result.status !== "executed") throw new Error("expected_execution");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.result.data?.process_id).toBe("job-42");
    expect(result.result.content).toContain("process_id: job-42");
    expect(result).not.toHaveProperty("operationInputReferences");
    expect(afterEffect).toHaveBeenCalledExactlyOnceWith({ executionId: "approved-probe", outcome: result });
  });

  it("charges the producer once for an identifier passed in result data", () => {
    const definition = { name: "test_read", params: {}, routingCapability: "semantic_lookup" } as const;
    const call = { tool: definition.name, params: {} };
    const budget = createRegisteredToolResultBudget({ call, definition });
    const measure = (ticket: string) => budget.assess({
      ok: true, content: "Issued", producedNewInformation: true, data: { ticket },
    }).serializedBytes;
    expect(measure("opaque:42") - measure("opaque")).toBe(Buffer.byteLength(":42"));
  });
});

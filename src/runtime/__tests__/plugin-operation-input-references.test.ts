import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseToolNormalInvocationContract } from "../../capabilities/normal-invocation/validator.js";
import { ABOT_RUNTIME_EXTENSION } from "../../plugin-contract/manifest.js";
import { projectOperationInputReferences } from "../adapters/registered-tool-worker-capabilities/operation-input-references.js";
import type { ToolExecutionResult } from "../../capabilities/tool-types.js";
import { createRegisteredToolResultBudget } from "../adapters/registered-tool-normal-invocations/execution/result-budget.js";
import { createRegisteredToolNormalInvocationExecutor } from "../adapters/registered-tool-normal-invocations.js";
import { eaFixture } from "./support/filesystem-ea-fixture.js";
import { projectRegisteredToolResultEnvelope } from "../adapters/registered-tool-worker-capabilities/result-envelope.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";
import { projectManifestRuntimeContract } from "../plugins/manifest-projection.js";

const declaration = { dataField: "ticket", consumerOperationId: "edit_text", inputParam: "range_ref" };
const issued = { kind: "operation_input", consumerOperationId: "edit_text", inputParam: "range_ref" };
const operation = { effect: "read_only", resultReferences: [declaration] } as const;
const literal = " opaque:42 ";
const pluginRoot = resolve("plugins/filesystem-ea");

function manifest() {
  return JSON.parse(readFileSync(resolve(pluginRoot, "plugin.json"), "utf8"));
}

function declaredOperation(raw: ReturnType<typeof manifest>) {
  return raw.extensions[ABOT_RUNTIME_EXTENSION].capabilities.read_text.operations.read_text;
}

function executed(data: Record<string, unknown>, ok = true): ToolExecutionResult {
  return {
    tool: "test_read", ok, content: "ticket: user-supplied-lookalike", producedNewInformation: true, data,
  };
}

describe("plugin-issued operation inputs", () => {
  it("retains the read, create, edit and insert declarations through registration", () => {
    const parsed = parseAgentPluginManifest(manifest(), "filesystem-ea");
    const projected = projectManifestRuntimeContract({
      manifest: parsed, pluginRoot, manifestPath: resolve(pluginRoot, "plugin.json"),
    }, ["read_text", "edit_text", "create_text"]);
    const declarations = projected.capabilities.flatMap(({ normalInvocation }) =>
      normalInvocation.operations.map(operation => operation.resultReferences));
    const binding = ["edit_text", "insert_text_after"].map(consumerOperationId => ({ ...declaration, dataField: "range_ref", consumerOperationId }));
    expect(declarations).toEqual([binding, binding, binding, binding]);
  });

  it.each([
    null, [], [{ ...declaration, dataField: "output.ticket" }], [{ ...declaration, dataField: "constructor" }],
    [{ ...declaration, extra: "x" }], [declaration, { ...declaration, dataField: "another" }],
  ])("rejects malformed declarations at both registration boundaries", (invalid) => {
    const raw = manifest();
    const operation = declaredOperation(raw);
    operation.resultReferences = invalid;
    expect(() => parseAgentPluginManifest(raw, "filesystem-ea")).toThrow(/resultReferences/u);
    expect(() => parseToolNormalInvocationContract("read_text", {
      version: 1, operations: [{ ...operation, operationId: "read_text" }],
    })).toThrow(/resultReferences/u);
  });

  it.each([
    { ...declaration, consumerOperationId: "unknown" }, { ...declaration, inputParam: "unknown" },
    { ...declaration, consumerOperationId: "read_text", inputParam: "start_byte" },
  ])("rejects unavailable or non-string consumer inputs in the complete manifest", (invalid) => {
    const raw = manifest();
    declaredOperation(raw).resultReferences = [invalid];
    expect(() => parseAgentPluginManifest(raw, "filesystem-ea")).toThrow(/resultReferences/u);
  });

  it("issues the exact literal only from an owned structured field of a successful producer", () => {
    const result = executed({ ticket: literal });
    const projection = projectOperationInputReferences(result, operation);
    expect(projection.operationInputReferences).toEqual([{ ...issued, value: literal }]);
    expect(Object.isFrozen(projection.operationInputReferences?.[0])).toBe(true);
    expect(projectOperationInputReferences(result)).toEqual({});
    expect(projectOperationInputReferences(executed({}), operation)).toEqual({});
    expect(projectOperationInputReferences(executed({ ticket: literal }, false), operation)).toEqual({});
    expect(projectOperationInputReferences({ ...result, content: "" }, operation)).toEqual({});
    expect(projectOperationInputReferences(result, { ...operation, effect: "mutating" })).toEqual({});
    for (const ticket of ["", " ", "x".repeat(257), 12, { ticket: literal }])
      expect(projectOperationInputReferences(executed({ ticket }), operation)).toEqual({});
  });

  it("returns the fresh reference to the current request without adding it to the durable mutation receipt", async () => {
    const fixture = await eaFixture();
    try {
      const request = await fixture.request({ permission: "ask" });
      const path = "test.txt";
      const fullPath = resolve(fixture.paths.agentWorkDir, path);
      await writeFile(fullPath, "before");
      const read = await request.port.execute({ tool: "read_text", params: { path } });
      const edit = await request.prepareBody("edit_text", { path, range_ref: read.data?.range_ref }, "after");
      const afterEffect = vi.fn(async () => {});
      const executor = createRegisteredToolNormalInvocationExecutor({
        registrations: request.registry.getNormalInvocations(), toolRegistry: request.port, requestId: "ea-request",
        abortSignal: new AbortController().signal, toolPermissionMode: "ask", nextApprovalId: () => "ea-approval",
        effectPersistence: { beforeEffect: async () => {}, afterEffect },
      });
      const restored = await executor.restore(edit.prepared.snapshot);
      if (restored.status !== "prepared" || !restored.approvalRequest) throw new Error("expected_restored_approval");
      restored.applyApprovalDecision({ approvalId: restored.approvalRequest.approvalId,
        actionFingerprint: restored.actionFingerprint, decision: { approved: true } });
      const result = await restored.execute("approved-edit");
      if (result.status !== "executed") throw new Error("expected_execution");
      const { operationInputReferences, ...durableReceipt } = result;
      const fresh = result.result.data?.range_ref;
      expect(typeof fresh).toBe("string");
      expect(fresh).not.toBe(read.data?.range_ref);
      expect(operationInputReferences).toEqual(["edit_text", "insert_text_after"].map(consumerOperationId => ({ ...issued, consumerOperationId, value: fresh })));
      expect(afterEffect).toHaveBeenCalledExactlyOnceWith({ executionId: "approved-edit", outcome: durableReceipt });
      expect(await readFile(fullPath, "utf8")).toBe("after");
    } finally {
      await fixture.dispose();
    }
  });

  it("charges the producer for the exact retained binding as well as the original result", () => {
    const definition = { name: "test_read", params: {}, routingCapability: "semantic_lookup" } as const;
    const call = { tool: definition.name, params: {} };
    const budget = createRegisteredToolResultBudget({ call, definition, operation });
    const legacyBudget = createRegisteredToolResultBudget({ call, definition });
    const result = { ...executed({ ticket: literal }), tool: call.tool };
    const projectedReferences = projectOperationInputReferences(result, operation).operationInputReferences;
    const before = projectRegisteredToolResultEnvelope(result, []);
    const after = projectRegisteredToolResultEnvelope(result, [], [], projectedReferences);
    const accountingDelta = budget.assess(result).serializedBytes - legacyBudget.assess(result).serializedBytes;
    expect(accountingDelta).toBe(Buffer.byteLength(JSON.stringify(after)) - Buffer.byteLength(JSON.stringify(before)));
    expect(accountingDelta).toBeGreaterThan(0);
  });
});

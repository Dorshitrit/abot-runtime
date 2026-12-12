import { expect, test } from "vitest";
import type { RegisteredToolNormalInvocation, ToolNormalInvocationOperation } from "../../capabilities/tool-types.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";
import { loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";

type Operation = ToolNormalInvocationOperation;
const reference = (consumerOperationId: string, inputParam = "token") =>
  ({ dataField: "receipt", consumerOperationId, inputParam });
function operation(operationId: string, extra: Partial<Operation> = {}): Operation {
  return { operationId, summary: "Process fixture data.", effect: "read_only", approval: "request_policy",
    input: { type: "object", additionalProperties: false, properties: {
      token: { type: "string", minLength: 1 }, alternate: { type: "string", minLength: 1 },
    }, required: [] }, ...extra };
}
function registration(toolName: string, operations: Operation[], pluginName?: string): RegisteredToolNormalInvocation {
  return { toolName, definition: { name: toolName, pluginName, routingCapability: "semantic_lookup", params: {} },
    contract: { version: 1, operations } };
}

test("only an independent read linked by its owner can supply a reference", () => {
  const target = operation("target");
  const dependent = operation("dependent", { input: { ...target.input, required: ["token"] },
    resultReferences: [reference("target")] });
  const optional = operation("optional", { resultReferences: [reference("target"), reference("target", "alternate")] });
  const multiRole = operation("multi_role", { resultReferences: [reference("optional"), reference("dependent")] });
  const update = operation("update", { effect: "mutating", resultReferences: [reference("target")] });
  const mixed = operation("mixed", { effect: "mixed", resultReferences: [reference("target")] });
  const self = operation("self", { resultReferences: [reference("self")] });
  const unrelated = operation("unrelated");
  const entries = projectAvailableTools([
    registration("first", [target, self, unrelated], "one"),
    registration("second", [update, dependent, optional, mixed, multiRole], "one"),
  ])!;
  const entry = (id: string) => entries.find(e => e.operationId === id)!;
  expect(entry("target").referenceSourceOperationIds).toEqual(["optional"]);
  expect(entry("optional").referenceSourceOperationIds).toEqual(["multi_role"]);
  expect(entry("dependent").referenceSourceOperationIds).toEqual(["multi_role"]);
  expect(entry("self")).not.toHaveProperty("referenceSourceOperationIds");
  expect(entry("unrelated")).not.toHaveProperty("referenceSourceOperationIds");
});

test("a filtered consumer cannot be substituted by another plugin or native registration", () => {
  const source = operation("alpha", { resultReferences: [reference("beta")] });
  const target = operation("beta");
  for (const [owner, otherOwner] of [["one", "two"], [undefined, undefined], ["other", undefined]] as const) {
    const entries = projectAvailableTools([
      registration("first", [source], owner), registration("other", [target], otherOwner),
    ])!;
    expect(entries.find(entry => entry.operationId === "beta")).not.toHaveProperty("referenceSourceOperationIds");
  }
  const entries = projectAvailableTools([registration("native", [source, target])])!;
  expect(entries.find(entry => entry.operationId === "beta")?.referenceSourceOperationIds).toEqual(["alpha"]);
});

test("installed file editing operations identify the read that can issue their range reference", () => {
  const { availableTools } = loadFullExecutionCatalog();
  for (const id of ["edit_text", "insert_text_after"])
    expect(availableTools.find(tool => tool.operationId === id)?.referenceSourceOperationIds).toEqual(["read_text"]);
});

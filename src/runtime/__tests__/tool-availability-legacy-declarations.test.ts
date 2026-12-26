import { expect, test } from "vitest";
import type { RegisteredToolNormalInvocation, ToolNormalInvocationOperation } from "../../capabilities/tool-types.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";

function registration(operations: ToolNormalInvocationOperation[]): RegisteredToolNormalInvocation {
  return { toolName: "fixture", definition: { name: "fixture", pluginName: "fixture", params: {} },
    contract: { version: 1, operations } };
}

test("legacy operation declarations do not influence discovery, delegation or available operations", () => {
  const source: ToolNormalInvocationOperation = {
    operationId: "inspect", priority: 8, summary: "Inspect fixture data.", approval: "request_policy",
    input: { type: "object", additionalProperties: false, properties: {}, required: [] },
  };
  const target: ToolNormalInvocationOperation = {
    operationId: "process", summary: "Process fixture data.", approval: "request_policy",
    input: { type: "object", additionalProperties: false, properties: {
      token: { type: "string", minLength: 1 },
    }, required: ["token"] },
  };
  const legacy = { ...source, resultReferences: [{ dataField: "receipt", consumerOperationId: "process", inputParam: "token" }] };
  for (const purpose of ["search", "delegation", undefined] as const) {
    const current = projectAvailableTools([registration([source, target])], purpose);
    expect(current?.[0]?.priority).toBe(8);
    expect(current?.map(tool => tool.operationId)).toEqual(["inspect", "process"]);
    expect(projectAvailableTools([registration([legacy, target])], purpose)).toEqual(current);
  }
});

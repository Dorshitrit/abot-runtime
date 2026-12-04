import { describe, expect, test } from "vitest";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { createExecutionAgentDecisionFormat, prepareExecutionAgentDecisionContract } from "../steps/execution-agent/format.js";
import { evidenceDescriptor } from "./support/execution-controls-evidence-fixture.js";

const contract = {
  capabilities: [evidenceDescriptor],
  loadableCapabilityIds: ["read.text", "read.document"],
  capabilityCatalogGroupIds: ["evidence", "read"],
  activeCapabilityCatalogGroupIds: ["evidence", "read"],
};

function parse(decision: Record<string, unknown>, options: Record<string, unknown> = contract) {
  return parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), options);
}

describe("load_capabilities contract", () => {
  test("the decision format offers loading only while loadable capabilities exist", () => {
    const offered = createExecutionAgentDecisionFormat(contract).schema;
    const { loadableCapabilityIds: _loadable, ...withoutLoadable } = contract;

    expect(validateJsonSchemaValue(offered, { decision: { action: "load_capabilities", capabilityIds: ["read.text"] } }))
      .toBeUndefined();
    expect(validateJsonSchemaValue(offered, { decision: { action: "load_capabilities", capabilityIds: ["evidence.apply"] } }))
      .toBeDefined();
    expect(JSON.stringify(createExecutionAgentDecisionFormat(withoutLoadable).schema)).not.toContain("load_capabilities");
  });

  test("accepts distinct loadable capability IDs and rejects anything else", () => {
    expect(parse({ action: "load_capabilities", capabilityIds: ["read.document", "read.text"] })).toMatchObject({
      ok: true, decision: { action: "load_capabilities", capabilityIds: ["read.document", "read.text"] },
    });
    for (const capabilityIds of [[], ["read.text", "read.text"], ["evidence.apply"], ["unknown"]])
      expect(parse({ action: "load_capabilities", capabilityIds })).toMatchObject({ ok: false });
    const { loadableCapabilityIds: _loadable, ...withoutLoadable } = contract;
    expect(parse({ action: "load_capabilities", capabilityIds: ["read.text"] }, withoutLoadable)).toMatchObject({
      ok: false, issues: [expect.objectContaining({ code: "execution_agent_capability_load_unavailable" })],
    });
  });

  test("a load carries no work-plan report", () => {
    expect(parse({ action: "load_capabilities", capabilityIds: ["read.text"], workPlan: null })).toMatchObject({
      ok: false, issues: [expect.objectContaining({ code: "execution_agent_work_plan_not_carried" })],
    });
  });

  test("a loadable capability is never also offered for invocation", () => {
    expect(() => prepareExecutionAgentDecisionContract({ ...contract, loadableCapabilityIds: ["evidence.apply"] }))
      .toThrow("execution_agent_loadable_capabilities_invalid");
  });
});

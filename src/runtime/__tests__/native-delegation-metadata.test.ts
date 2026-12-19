import { expect, test } from "vitest";
import type { RegisteredToolNormalInvocation } from "../../capabilities/tool-types.js";
import { CORE_TOOL_CONTRACTS } from "../capabilities/core-tool-contracts.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";
import { isCapabilityBriefMessage, projectCapabilityBriefAtHeadroom } from "../context/capability-brief.js";
import { buildSupervisorCapabilityBriefOptions } from "../steps/supervisor-decision/capability-brief.js";
import { createPlannerBriefFixture } from "./support/planner-capability-brief-fixture.js";

const { scheduling } = CORE_TOOL_CONTRACTS;
const native: RegisteredToolNormalInvocation = {
  toolName: scheduling.name,
  contract: scheduling.normalInvocation,
  definition: {
    name: scheduling.name, catalogGroups: ["scheduling"], routingCapability: "semantic_mutation",
    description: "Internal execution details.", params: {},
  },
};

test("Supervisor and Planner receive one native delegation description without changing direct discovery", () => {
  const description = scheduling.delegationDescription;
  if (!description) throw new Error("missing_schedule_delegation_description");
  const entries = projectAvailableTools([native], "delegation")!;
  expect(entries.length).toBeGreaterThan(1);
  expect(entries.every(entry => entry.description === description)).toBe(true);
  expect(projectAvailableTools([native])).toEqual(entries.map(({ description: _, ...entry }) => entry));

  const { input, request } = createPlannerBriefFixture({ entries });
  const groups = input.availableWorkerCapabilityCatalog;
  const supervisor = buildSupervisorCapabilityBriefOptions(request, {
    allowedRoleIds: ["worker"], availableWorkerCapabilityCatalog: groups,
  });
  const supervisorBrief = projectCapabilityBriefAtHeadroom({
    groups, entries: supervisor.capabilityBriefEntries, headroom: 32_000,
  });
  const plannerBrief = input.context.messages.find(isCapabilityBriefMessage);
  for (const brief of [plannerBrief, supervisorBrief.message]) {
    expect(brief?.content.split(description)).toHaveLength(2);
    expect(brief?.content).not.toContain(native.definition.description!);
  }
});

test("native delegation metadata cannot leak to plugins, unrelated tools or unavailable operations", () => {
  const plugin = { ...native, definition: { ...native.definition, pluginName: "external" } };
  const other = { ...native, toolName: "other", definition: { ...native.definition, name: "other" } };
  const unrelated = { ...native, contract: CORE_TOOL_CONTRACTS.skills.normalInvocation };
  for (const registration of [plugin, other, unrelated]) {
    expect(projectAvailableTools([registration], "delegation")).toEqual(projectAvailableTools([registration]));
  }
  expect(projectAvailableTools([], "delegation")).toEqual([]);
});

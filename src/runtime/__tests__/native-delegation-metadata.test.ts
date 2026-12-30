import { expect, test } from "vitest";
import type { RegisteredToolNormalInvocation } from "../../capabilities/tool-types.js";
import { CORE_TOOL_CONTRACTS } from "../capabilities/core-tool-contracts.js";
import { projectAvailableTools } from "../capabilities/tool-availability.js";
import { projectCapabilityBriefAtHeadroom } from "../context/capability-brief.js";
import { buildSupervisorCapabilityBriefOptions } from "../steps/supervisor-decision/capability-brief.js";
import { createProcedureOrchestrationFixture } from "./support/supervisor-procedure-orchestration-fixture.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";

const { scheduling } = CORE_TOOL_CONTRACTS;
const native: RegisteredToolNormalInvocation = {
  toolName: scheduling.name,
  contract: scheduling.normalInvocation,
  definition: {
    name: scheduling.name, catalogGroups: ["scheduling"], routingCapability: "semantic_mutation",
    description: "Internal execution details.", params: {},
  },
};

test("Supervisor receives one native delegation description without changing direct discovery", () => {
  const description = scheduling.delegationDescription;
  if (!description) throw new Error("missing_schedule_delegation_description");
  const entries = projectAvailableTools([native], "delegation")!;
  expect(entries.length).toBeGreaterThan(1);
  expect(entries.every(entry => entry.description === description)).toBe(true);
  expect(projectAvailableTools([native])).toEqual(entries.map(({ description: _, ...entry }) => entry));

  const base = createProcedureOrchestrationFixture(() => ({ requiresProcedure: true }));
  const request = createTestRequestExecutionScopeWithCapabilities(base.request, () => ({
    getAvailableTools: () => entries,
    getDescriptors: () => entries.map(entry => ({
      capabilityId: entry.operationId, summary: entry.summary, effect: "observation" as const,
      catalogGroups: entry.catalogGroups,
      controls: { type: "object" as const, properties: {}, required: [], additionalProperties: false },
    })),
    getAdapters: () => [],
  }));
  const groups = [{ groupId: "scheduling", memberCount: entries.length, effects: ["observation"] }] as const;
  const supervisor = buildSupervisorCapabilityBriefOptions(request, {
    allowedRoleIds: ["worker"], availableWorkerCapabilityCatalog: groups,
  });
  const supervisorBrief = projectCapabilityBriefAtHeadroom({
    groups, entries: supervisor.capabilityBriefEntries, headroom: 32_000,
  });
  expect(supervisorBrief.message?.content.split(description)).toHaveLength(2);
  expect(supervisorBrief.message?.content).not.toContain(native.definition.description!);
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

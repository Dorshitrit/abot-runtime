import { describe, expect, test } from "vitest";
import {
  createExecutionAgentDecisionFormat,
  parseExecutionAgentDecisionOutput,
} from "../steps/execution-agent/index.js";
import { resolveExecutionDecisionRepairFormat } from "../steps/execution-agent/decision-repair-format.js";
import { resolveStructuredOutputRepair } from "../model/structured-output-repair.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { USER_INTERACTION_TEXT_MAX_LENGTH } from "../user-interactions/contracts.js";

const options = {
  allowPlanner: true,
  allowMemoryRecall: true,
  allowToolSearch: true,
  allowUserInteraction: true,
};
const message = { kind: "message", text: "מצאתי את נקודת החיבור; אבדוק את החוזה." };
const planner = { action: "invoke_planner", objective: "Plan the requested work." };
const envelope = (decision: unknown) => JSON.stringify({ decision });

type Variant = {
  properties: Record<string, unknown> & { action: { enum: readonly string[] } };
  required: readonly string[];
};

function decisionVariants(schema: Record<string, unknown>): readonly Variant[] {
  const properties = schema.properties as { decision: { anyOf: readonly Variant[] } };
  return properties.decision.anyOf;
}

describe("EA optional user interaction decision", () => {
  test("offers a nullable message only on nonterminal actions without multiplying variants", () => {
    const disabled = createExecutionAgentDecisionFormat({ ...options, allowUserInteraction: false });
    const enabled = createExecutionAgentDecisionFormat(options);
    const disabledVariants = decisionVariants(disabled.schema);
    const enabledVariants = decisionVariants(enabled.schema);
    expect(enabledVariants).toHaveLength(disabledVariants.length);
    enabledVariants.forEach((variant) => {
      const action = variant.properties.action.enum[0];
      if (action === "respond" || action === "blocked") {
        expect(variant.properties).not.toHaveProperty("interaction");
        return;
      }
      expect(variant.required).toContain("interaction");
      expect(variant.properties.interaction).toEqual({
        anyOf: [
          { type: "null" },
          {
            type: "object", additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["message"] },
              text: { type: "string", minLength: 1, maxLength: USER_INTERACTION_TEXT_MAX_LENGTH },
            },
            required: ["kind", "text"],
          },
        ],
      });
    });
    expect(JSON.stringify(disabled.schema)).not.toContain('"interaction"');
  });

  test("a single carrier stays inline and an unavailable interaction adds no definition", () => {
    const single = projectStableExecutionDecisionFormat({ allowToolSearch: true, allowUserInteraction: true }, []);
    const disabled = projectStableExecutionDecisionFormat({ ...options, allowUserInteraction: false }, []);
    for (const format of [single, disabled]) {
      expect(format.schema.$defs).toBeUndefined();
      expect(format.inlineableDefinition).toBeUndefined();
    }
    const carriers = decisionVariants(single.schema).filter(variant => "interaction" in variant.properties);
    expect(carriers).toHaveLength(1);
    expect(carriers[0]!.properties.interaction).toHaveProperty("anyOf");
    expect(decisionVariants(disabled.schema).every(variant => !("interaction" in variant.properties))).toBe(true);
  });

  test("missing kind triggers schema repair for inline and shared interactions", () => {
    const stable = projectStableExecutionDecisionFormat(options, []);
    const invalid = envelope({ ...planner, interaction: { text: "Checking." } });
    expect(parseStableExecutionAgentDecisionOutput(invalid, options, stable)).toMatchObject({
      ok: false, issues: [{ code: "execution_agent_interaction_invalid" }],
    });
    for (const format of [createExecutionAgentDecisionFormat(options), stable]) {
      expect(resolveStructuredOutputRepair(invalid, format)).toBe("json_schema_violation");
      for (const interaction of [message, null])
        expect(resolveStructuredOutputRepair(envelope({ ...planner, interaction }), format)).toBeUndefined();
    }
    const repair = resolveExecutionDecisionRepairFormat(invalid, stable);
    expect(repair?.subsets).toHaveLength(1);
    expect(repair!.subsets[0]).toMatchObject({
      $defs: { interaction: (stable.schema.$defs as Record<string, unknown>).interaction },
      properties: { decision: { properties: {
        action: { enum: ["invoke_planner"] }, interaction: { $ref: "#/$defs/interaction" },
      } } },
    });
    expect(parseStableExecutionAgentDecisionOutput(envelope({ ...planner, interaction: JSON.stringify(message) }), options, stable))
      .toEqual({ ok: true, decision: { ...planner, interaction: message } });
  });

  test.each([
    planner,
    { action: "search_tools", query: "files" },
    { action: "recall_memory", query: "Find prior project conventions." },
  ])("preserves a valid message with $action", (action) => {
    expect(parseExecutionAgentDecisionOutput(envelope({ ...action, interaction: message }), options))
      .toEqual({ ok: true, decision: { ...action, interaction: message } });
  });

  test.each([undefined, null])("allows no update (%s)", (interaction) => {
    expect(parseExecutionAgentDecisionOutput(envelope({ ...planner, interaction }), options))
      .toEqual({ ok: true, decision: planner });
  });

  test("keeps requests without the service on the original contract", () => {
    expect(parseExecutionAgentDecisionOutput(envelope(planner), { allowPlanner: true }))
      .toEqual({ ok: true, decision: planner });
    expect(parseExecutionAgentDecisionOutput(envelope({ ...planner, interaction: message }), {
      allowPlanner: true,
    })).toMatchObject({ ok: false, issues: [{ code: "execution_agent_interaction_invalid" }] });
  });

  test.each([
    { kind: "question", text: "Choose a path." },
    { kind: "message", text: "" },
    { kind: "message", text: "  \n " },
    { kind: "message", text: "x".repeat(USER_INTERACTION_TEXT_MAX_LENGTH + 1) },
    { kind: "message", text: "Progress.", requestId: "model-invented" },
    { kind: "message" },
    "Progress.",
    [],
  ])("rejects malformed or unsupported interaction %#", (interaction) => {
    expect(parseExecutionAgentDecisionOutput(envelope({ ...planner, interaction }), options))
      .toMatchObject({ ok: false, issues: [{ code: "execution_agent_interaction_invalid" }] });
  });

  test.each([
    { action: "respond" },
    { action: "blocked", response: "Need a target." },
    { action: "reconsider_capability_selection" },
  ])("does not let $action carry an update", (action) => {
    for (const interaction of [message, null])
      expect(parseExecutionAgentDecisionOutput(envelope({ ...action, interaction }), options))
        .toMatchObject({ ok: false, issues: [{ code: "execution_agent_interaction_invalid" }] });
  });

  test("composes one interaction with the existing work plan report", () => {
    const workPlan = {
      mode: "adopt", sourceResultRef: "result-1",
      itemUpdates: [{ itemId: "item-1", status: "in_progress" }],
    };
    const decision = { ...planner, interaction: message, workPlan };
    const contract = {
      ...options,
      workPlan: { sources: [{ sourceResultRef: "result-1", itemIds: ["item-1"] }] },
    };
    expect(parseExecutionAgentDecisionOutput(envelope(decision), contract))
      .toEqual({ ok: true, decision });
    const variants = decisionVariants(createExecutionAgentDecisionFormat(contract).schema);
    expect(variants.filter((variant) => variant.properties.action.enum[0] === "invoke_planner"))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ required: expect.arrayContaining(["interaction", "workPlan"]) }),
      ]));
  });
});

import { describe, expect, test } from "vitest";
import { projectLlamaCppFormat } from "../../model-gateway/providers/llamacpp/schema-format.js";
import {
  projectAnthropicFormat, projectOllamaFormat, projectOpenAIResponsesFormat,
} from "../../model-gateway/structured-output/projection.js";
import type { ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { resolveExecutionDecisionRepairFormat } from "../steps/execution-agent/decision-repair-format.js";
import { createStableExecutionAgentDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import {
  stableDecisionVariants, stableFormatOptions, stableReadCapability, stableWriteCapability, type DecisionSchemaNode,
} from "./support/stable-decision-fixture.js";

/** An observation with its own control, so it gets a decision variant and a batch alternative of its own. */
function observation(capabilityId: string, control: string): CapabilityDescriptor {
  return { ...stableReadCapability, capabilityId, controls: { type: "object", additionalProperties: false,
    properties: { [control]: { type: "string", minLength: 1, maxLength: 1_024 } }, required: [control] } };
}

// list_dir shares read_file's controls, so one offered variant carries both capability ids.
const format = createStableExecutionAgentDecisionFormat({ ...stableFormatOptions, capabilities: [
  stableReadCapability, { ...stableReadCapability, capabilityId: "list_dir" }, observation("search_text", "query"), stableWriteCapability] });
const original = stableDecisionVariants(format.schema as DecisionSchemaNode);

function repairFor(output: unknown, repaired: ModelGatewayJsonSchemaFormat = format) {
  const repair = resolveExecutionDecisionRepairFormat(typeof output === "string" ? output : JSON.stringify(output), repaired);
  if (!repair) throw new Error("expected a repair format");
  return repair;
}

/** One label per offered variant: the action, a single capability's ids, and a batch's alternatives. */
function offered(schema: unknown): string[] {
  return stableDecisionVariants(schema as DecisionSchemaNode).map((variant) => {
    const first = variant.properties!.invocations?.properties?.first;
    const items = first?.$ref ? (schema as DecisionSchemaNode).$defs![first.$ref.slice("#/$defs/".length)] : first;
    const alternatives = items ? (items.anyOf ?? [items]).map((alternative) => alternative.properties!.capabilityId!.enum!.join("+")) : [];
    return [variant.properties!.action!.enum!.join("|"), ...(variant.properties!.capabilityId?.enum ?? []),
      ...(items ? [`[${alternatives.join(",")}]`] : [])].join(":");
  });
}

function references(schema: unknown): string[] {
  return [...JSON.stringify(schema).matchAll(/"#\/\$defs\/([^"]+)"/g)].map(([, name]) => name!);
}

function batchOf(...capabilityIds: string[]) {
  return { decision: { action: "invoke_capabilities", invocations: capabilityIds.map((capabilityId) => ({ capabilityId })) } };
}

const readChoice = { action: "invoke_capability", capabilityId: "read_file", controlsEvidenceExecutionIds: ["not offered"] };

describe("EA decision repair format", () => {
  test.each([
    ["the envelope", { decision: readChoice }],
    ["a JSON string", { decision: JSON.stringify(readChoice) }],
    ["a second envelope", { decision: { decision: readChoice } }],
    ["the root", readChoice],
    // A model that calls the capability by name sends its fields without the action.
    ["the root without its action", { capabilityId: "read_file", controlsEvidenceExecutionIds: "[]", selectionControls: "null" }],
    ["the envelope without its action", { decision: { capabilityId: "read_file" } }],
  ])("offers only the chosen capability when the choice is in %s", (_placement, output) => {
    const repair = repairFor(output);
    expect(repair.kind).toBe("narrowed");
    expect(repair.subsets.map(offered)).toEqual([["invoke_capability:read_file"]]);
    const shared = original.find((variant) => variant.properties?.capabilityId?.enum?.includes("read_file"))!;
    expect(shared.properties!.capabilityId!.enum).toEqual(["list_dir", "read_file"]);
    expect(stableDecisionVariants(repair.subsets[0] as DecisionSchemaNode)[0]).toEqual({
      ...shared, properties: { ...shared.properties, capabilityId: { ...shared.properties!.capabilityId, enum: ["read_file"] } },
    });
    // Only referenced definitions remain, and every reference still resolves.
    const definitions = Object.keys((repair.subsets[0] as DecisionSchemaNode).$defs ?? {});
    expect(new Set(references(repair.subsets[0]))).toEqual(new Set(definitions));
    expect(definitions.length).toBeLessThan(Object.keys((format.schema as DecisionSchemaNode).$defs!).length);
  });

  test("a batch of one keeps that capability as a batch and as one call, then as one call alone", () => {
    const repair = repairFor(batchOf("read_file"));
    expect(repair.kind).toBe("narrowed");
    expect(repair.subsets.map(offered)).toEqual([
      ["invoke_capabilities:[read_file]", "invoke_capability:read_file"],
      ["invoke_capability:read_file"],
    ]);
  });

  test("a batch keeps only the capabilities it names, then shrinks to the batch alone and to its first capability", () => {
    const repair = repairFor(batchOf("search_text", "read_file", "search_text", "write_file"));
    expect(repair.subsets.map(offered)).toEqual([
      ["invoke_capabilities:[read_file,search_text,write_file]", "invoke_capability:read_file", "invoke_capability:search_text", "invoke_capability:write_file"],
      ["invoke_capabilities:[read_file,search_text,write_file]"],
      ["invoke_capability:search_text"],
    ]);
    for (const subset of repair.subsets) {
      expect(new Set(references(subset))).toEqual(new Set(Object.keys((subset as DecisionSchemaNode).$defs ?? {})));
    }
  });

  test("independent writes can be repaired as a batch or a single call", () => {
    expect(repairFor(batchOf("write_file", "write_file")).subsets.map(offered)).toEqual([
      ["invoke_capabilities:[write_file]", "invoke_capability:write_file"],
      ["invoke_capability:write_file"],
    ]);
  });

  test("a batch whose capabilities cannot be read stays whole, then names its capabilities for the next repair", () => {
    const repair = repairFor({ decision: { action: "invoke_capabilities", invocations: "read_file" } });
    expect(repair.kind).toBe("narrowed");
    expect(repair.subsets).toHaveLength(2);
    expect(offered(repair.subsets[0])).toEqual(["invoke_capabilities:[list_dir+read_file,search_text,write_file]"]);
    expect(repair.subsets[1]).toEqual(repairFor("unreadable").subsets.at(-1));
  });

  test.each([
    ["blocked", ["blocked"]],
    ["respond", ["respond", "respond"]],
  ])("keeps every variant of the chosen %s action", (action, expected) => {
    const repair = repairFor({ decision: { action, response: 42 } });
    expect(repair.kind).toBe("narrowed");
    expect(repair.subsets.map(offered)).toEqual([expected]);
  });

  test.each([
    ["text instead of a decision", "I will answer the user directly."],
    ["a capability that is not offered", { decision: { action: "invoke_capability", capabilityId: "delete_everything" } }],
    ["a capability that is not offered and no action", { capabilityId: "delete_everything" }],
    ["one capability beside a batch and no action", { capabilityId: "read_file", invocations: [{ capabilityId: "search_text" }] }],
    ["an action that is not offered", { decision: { action: "improvise" } }],
    ["a JSON array", "[]"],
  ])("shrinks capability variants to their selection for %s and keeps every other action whole", (_case, output) => {
    const repair = repairFor(output);
    expect(repair.kind).toBe("full");
    expect(repair.subsets).toHaveLength(2);
    const complete = stableDecisionVariants(repair.subsets[0] as DecisionSchemaNode);
    const fallback = repair.subsets[1] as DecisionSchemaNode;
    const collapsed = stableDecisionVariants(fallback);
    expect(collapsed).toHaveLength(original.length);
    original.forEach((variant, index) => {
      const action = variant.properties!.action!.enum![0]!;
      if (action !== "invoke_capabilities") expect(complete[index]).toEqual(variant);
      if (action === "invoke_capability") {
        expect(collapsed[index]).toEqual({ type: "object", additionalProperties: false, required: ["action", "capabilityId"],
          properties: { action: variant.properties!.action, capabilityId: variant.properties!.capabilityId } });
      } else if (action === "invoke_capabilities") {
        // A batch names its capabilities, so the next repair can narrow to them.
        const batch = collapsed[index]!.properties!.invocations!;
        expect(batch.required).toEqual(["first", "remaining"]);
        expect(batch.properties!.remaining!.items).toEqual(batch.properties!.first);
        expect(fallback.$defs![batch.properties!.first!.$ref!.slice("#/$defs/".length)]).toEqual({
          type: "object", additionalProperties: false, required: ["capabilityId"],
          properties: { capabilityId: { type: "string", enum: ["list_dir", "read_file", "search_text", "write_file"] } },
        });
      } else {
        expect(collapsed[index]).toEqual(variant);
      }
    });
  });

  test("a projected repair always requires at least two batch entries, even after unsupported bounds are removed", () => {
    const first = { capabilityId: "read_file" };
    for (const output of ["unreadable", batchOf("read_file")]) {
      const projected = projectAnthropicFormat({ ...format, enforceableSubsets: repairFor(output).subsets });
      if (projected.transport !== "json_output") throw new Error("expected an enforceable repair");
      const variant = stableDecisionVariants(projected.schema as DecisionSchemaNode)
        .find(v => v.properties!.action!.enum!.includes("invoke_capabilities"))!;
      const batch = variant.properties!.invocations!;
      expect(validateJsonSchemaValue(batch, [first])).toBeDefined();
      expect(validateJsonSchemaValue(batch, { first, remaining: [] })).toBeDefined();
      expect(validateJsonSchemaValue(batch, { remaining: [first] })).toBeDefined();
      expect(validateJsonSchemaValue(batch, { first, remaining: [first] })).toBeUndefined();
    }
  });

  test("a batch named after a collapsed repair is narrowed to the capabilities it names", () => {
    const invocations = { first: { capabilityId: "read_file" }, remaining: [{ capabilityId: "search_text" }] };
    expect(repairFor({ decision: { action: "invoke_capabilities", invocations } }).subsets.map(offered)[0]).toEqual(
      ["invoke_capabilities:[read_file,search_text]", "invoke_capability:read_file", "invoke_capability:search_text"]);
  });

  test("narrowed repairs fit on their first offer, while a large unreadable decision falls back to selections", () => {
    expect(projectAnthropicFormat(format).transport).toBe("tool");
    const outputs = [
      ...original.flatMap((variant) => (variant.properties!.capabilityId?.enum ?? [undefined]).map((capabilityId) =>
        ({ decision: { action: variant.properties!.action!.enum![0], capabilityId } }))),
      batchOf("read_file", "search_text"),
    ];
    for (const output of outputs) {
      const projection = projectAnthropicFormat({ ...format, enforceableSubsets: repairFor(output).subsets });
      expect(projection, JSON.stringify(output)).toMatchObject({ transport: "json_output", subsetIndex: 0 });
    }
    const { subsets } = repairFor("plain text");
    expect(projectAnthropicFormat({ ...format, enforceableSubsets: subsets }))
      .toMatchObject({ transport: "json_output", subsetIndex: 1 });
  });

  test("a batch too large to enforce with its single calls is enforced as the batch alone", () => {
    const observations = Array.from({ length: 8 }, (_, index) => observation(`observe_${index}`, `target${index}`));
    const large = createStableExecutionAgentDecisionFormat({ ...stableFormatOptions, capabilities: [...observations, stableWriteCapability] });
    const { subsets } = repairFor(batchOf(...observations.map(({ capabilityId }) => capabilityId)), large);
    expect(subsets.map((subset) => offered(subset).length)).toEqual([9, 1, 1]);
    // The whole offer is over the provider's union limit, so alone it would fall back to the unenforced tool.
    expect(projectAnthropicFormat({ ...large, enforceableSubsets: [subsets[0]!] }).transport).toBe("tool");
    expect(projectAnthropicFormat({ ...large, enforceableSubsets: subsets })).toMatchObject({ transport: "json_output", subsetIndex: 1 });
  });

  test("a provider that already enforces the full schema sends the same request with or without the offers", () => {
    const offering = { ...format, enforceableSubsets: repairFor(batchOf("read_file", "search_text")).subsets };
    expect(projectOpenAIResponsesFormat(offering)).toEqual(projectOpenAIResponsesFormat(format));
    expect(projectOllamaFormat(offering)).toEqual(projectOllamaFormat(format));
    expect(projectLlamaCppFormat(offering)).toEqual(projectLlamaCppFormat(format));
  });
});

import type { ModelParameterProfile, ModelParameterValue, ResolvedModelParameter } from "../../shared/model-parameters.js";
import { MODEL_PARAMETER_DEFINITIONS } from "../../shared/model-parameter-validation.js";
import type { LlamaTemplateReasoning } from "../providers/llamacpp/template-reasoning.js";

type Reasoning = ModelParameterProfile["reasoning"];
type Mode = ResolvedModelParameter["reasoningMode"];
const savedEfforts = MODEL_PARAMETER_DEFINITIONS.find(definition => definition.key === "reasoning_effort")!
  .values!.filter((value): value is string => typeof value === "string");

/** Refinement only. A model's explicit restrictions still apply. Positive
 * legacy values all mean enabled for a switch, never distinct wire levels. */
export function templateParameters(
  provider: string, detected: LlamaTemplateReasoning | undefined, declared: Reasoning,
): { mode?: Mode; reasoning?: Reasoning } {
  if (provider !== "llamacpp") return { reasoning: declared };
  if (!detected) return { mode: declared ? "levels" : "unknown", reasoning: declared };
  if (detected.kind === "unsupported") return { mode: "unsupported" };
  const canDisableThinking = detected.canDisableThinking &&
    (!declared || (declared.canDisableThinking === true && declared.efforts.includes("none")));
  const efforts = savedEfforts.filter(value => {
    if (value === "none") return canDisableThinking;
    if (declared && !declared.efforts.includes(value)) return false;
    return detected.kind === "toggle" || detected.levels.includes(value);
  });
  return { mode: detected.kind, reasoning: { efforts, canDisableThinking, mappings: declared?.mappings } };
}

export function effortChoices(
  mode: Mode, available: readonly ModelParameterValue[] | undefined, canDisable: boolean | undefined,
): readonly ModelParameterValue[] | undefined {
  if (mode === "unknown" || mode === "unsupported") return [];
  const values = available?.filter(value => value !== "none" || canDisable === true);
  if (mode !== "toggle") return values;
  const on = values?.includes("medium") ? "medium" : values?.find(value => value !== "none");
  const choices: ModelParameterValue[] = values?.includes("none") ? ["none"] : [];
  if (on !== undefined) choices.push(on);
  return choices;
}

export function effortEvidenceNote(mode: Mode, detected: boolean): string | undefined {
  if (mode === "unknown") return "Template support is unverified. Existing settings are preserved.";
  if (mode === "levels" && !detected) return "Levels come from the model profile. The active template has not been verified.";
  if (mode === "toggle") return "The chat template switches thinking on or off.";
  if (mode === "unsupported") return "This template exposes no reasoning controls.";
  return undefined;
}

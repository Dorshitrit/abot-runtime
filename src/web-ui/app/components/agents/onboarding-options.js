export const AGENT_COLORS = Object.freeze({ blue: "#7aaee7", sand: "#dcb37b", mint: "#7dc1aa", lilac: "#ae98cd", ivory: "#d3d9cd" });
export const AGENT_FOCUS = Object.freeze({
  research: { label: "Research & explain", hint: "Find, compare, make sense", name: "Scout" },
  writing: { label: "Write & edit", hint: "Find the right words", name: "Quill" },
  coding: { label: "Build & troubleshoot", hint: "Code, debug, improve", name: "Patch" },
  planning: { label: "Plan & organize", hint: "Turn ideas into next steps", name: "Atlas" },
  everyday: { label: "Everyday help", hint: "A flexible thinking partner", name: "Nova" },
  custom: { label: "Something else", hint: "Give it your own focus", name: "Echo" },
});
export const AGENT_OUTPUTS = Object.freeze({ recommendations: "Clear recommendations", summaries: "Concise summaries", comparisons: "Side-by-side comparisons", drafts: "Ready-to-use drafts", plans: "Actionable plans", code: "Working code" });
export const AGENT_STYLES = Object.freeze({ concise: { label: "Concise" }, balanced: { label: "Balanced" }, detailed: { label: "Detailed" } });
export const AGENT_ASKS = Object.freeze({ unclear: "An unclear goal", tradeoffs: "Meaningful tradeoffs", direction: "A change of direction" });
export const AGENT_UPDATES = Object.freeze({ needed: { label: "When I’m needed" }, milestones: { label: "Key milestones" }, brief: { label: "Brief progress updates" } });
export function emptyAgentDraft() {
  return { role: "", outputs: [], style: "balanced", asks: ["unclear", "tradeoffs"], updates: "needed", custom: "", notes: "", name: "", modelProfileId: "", color: "blue", toolPermissionMode: "ask", projectId: "" };
}
// Older drafts can contain retired fields. Restore only current authoring choices.
export function restoreAgentDraft(saved, initial = emptyAgentDraft()) {
  const draft = structuredClone(initial);
  for (const key of Object.keys(draft)) if (Object.hasOwn(saved, key)) draft[key] = saved[key];
  return draft;
}
export function validateAgentDraft(draft, step, models = []) {
  if (step === 0 && !AGENT_FOCUS[draft.role]) return "Choose a focus to get started.";
  if (step === 0 && draft.role === "custom" && !draft.custom.trim()) return "Add a short description of their focus.";
  if (step === 1 && !draft.outputs.length) return "Choose at least one preferred result.";
  if (step !== 3) return "";
  if (!draft.name.trim()) return "Give your agent a name.";
  if (!models.some((model) => model.id === draft.modelProfileId)) return "Choose an available model.";
  return "";
}
export function agentDraftAuthoring(draft, initial) {
  const onboarding = Object.fromEntries(["role", "outputs", "style", "asks", "updates", "custom", "notes", "color"].map(key => [key, draft[key]]));
  const project = (draft.projectId ?? "") === (initial?.projectId ?? "") ? {} : { projectId: draft.projectId || null };
  return { name: draft.name, icon: `pebbles-${draft.color}`, modelProfileId: draft.modelProfileId, toolPermissionMode: draft.toolPermissionMode, onboarding, ...project };
}
export function agentDraftFromDetail(detail) {
  const definition = detail.agent.definition;
  const draft = restoreAgentDraft({ ...(definition.onboarding || detail.onboarding || detail.settings?.onboarding || {}), name: definition.name, modelProfileId: definition.modelProfileId, toolPermissionMode: definition.toolPermissionMode });
  draft.projectId = definition.projectId ?? "";
  draft.color = Object.hasOwn(AGENT_COLORS, String(definition.icon).replace("pebbles-", "")) ? definition.icon.replace("pebbles-", "") : "mint";
  if (!draft.role) { draft.role = "custom"; draft.custom = definition.basePrompt; }
  if (!draft.outputs.length) draft.outputs = ["recommendations"];
  return draft;
}

// A saved raw prompt may exceed the onboarding focus field. An identity edit
// can still submit the existing raw definition without storing the prompt as a focus.
export function unchangedLongManualPrompt(initial, draft, definition) {
  if (!initial || definition?.onboarding || !(definition?.basePrompt.length > 2000)) return null;
  if (draft.role !== "custom" || draft.custom !== definition.basePrompt) return null;
  const preferences = ["outputs", "asks", "style", "updates", "notes"];
  if (preferences.some(key => JSON.stringify(initial[key]) !== JSON.stringify(draft[key]))) return null;
  return definition.basePrompt;
}

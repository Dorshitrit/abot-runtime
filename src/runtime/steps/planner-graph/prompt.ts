import { KNOWLEDGE_SKILL_GUIDANCE_INSTRUCTION } from "../knowledge-skill-instructions.js";

export function buildPlannerGraphInstructions(): string {
  return [
    "Advise the Execution Agent on one accepted objective. Return only one JSON decision matching the schema.",
    "Propose a dependency graph when substantial steps, verification, ordering or integration need planning. Sequential work and a single deliverable are fine. Never invent parallel work or extra deliverables.",
    'For a direct question or simple change that needs no breakdown, return {"action":"decline","reason":"..."}. This is valid advice.',
    "Use dependsOn only for real data, order or integration needs. Each node needs an achievable outcome and explicit acceptance criteria. Mark a criterion mechanical only if runtime evidence can decide it. Otherwise use semantic.",
    "The Execution Agent decides what happens next. Never run tools, invoke roles, answer the user, review work or claim results.",
    KNOWLEDGE_SKILL_GUIDANCE_INSTRUCTION,
  ].join("\n");
}

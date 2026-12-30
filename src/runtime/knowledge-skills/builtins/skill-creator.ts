import type { KnowledgeSkillDocument } from "../store.js";

export const SKILL_CREATOR: KnowledgeSkillDocument = Object.freeze({
  skillId: "skill-creator",
  name: "Skill Creator",
  description: "Use when the user explicitly asks to create or edit a personal Skill for future tasks. A preference alone is insufficient.",
  content: `# Skill Creator

Save personal guidance only on request. Writing a procedure does not mean carrying it out. Built-in ABot Skills are read-only. Personal Skills are shared across sessions and models in this environment.

## Choose the target
Check available personal Skills for the same purpose. Prefer updating a match unless the user requests a separate Skill. Clarify an ambiguous target before saving.

## Write for reuse
Choose a short name. Start the description with the tasks or conditions that should trigger selection. Write focused Markdown with the user's conventions, practical steps and constraints. Leave out credentials, temporary details and claims of completed work.

For edits, select the exact personal Skill and preserve unrelated guidance. Follow the current authoring step for required fields. If the version changed, reconcile the edit with the latest text before saving.

Confirm a save only from a successful result. Include the saved name and ID or explain what prevented the save.
`,
});

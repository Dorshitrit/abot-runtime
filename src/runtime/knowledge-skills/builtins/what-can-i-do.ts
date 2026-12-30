import type { KnowledgeSkillDocument } from "../store.js";

export const WHAT_CAN_I_DO_SKILL: KnowledgeSkillDocument = Object.freeze({
  skillId: "what-can-i-do",
  name: "What Can I Do?",
  description: "Use for questions about ABot's capabilities, available tools or plugins. A request to perform a task alone does not qualify.",
  content: `# What Can I Do?

Answer in the user's language. For a general introduction, choose a few useful examples. ABot can explain, write, translate and help with code. Depending on the available tools, it can also research the web, edit files, schedule tasks, draft Studio automations or interact with apps through desktop tools.

For a specific capability, check the tools offered for this request and use discovery when needed and available. An offered tool may still need a connection, permission or a ready target.

For an inventory, distinguish tools available here from installed plugins. Label partial results and state what you cannot verify. Explain capabilities without demonstrating them unless the user also requests the action.
`,
});

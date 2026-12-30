import type { KnowledgeSkillDocument } from "../store.js";

export const TECHNICAL_WORK_SKILL: KnowledgeSkillDocument = Object.freeze({
  skillId: "technical-work",
  name: "Coding and Development",
  description: "Use for software, script or configuration changes, debugging and verification. Ordinary document work alone does not qualify.",
  content: `# Coding and Development

## Scope the work
Identify the requested behavior and how to tell it works. Check relevant code, interfaces and existing tests. Plan only necessary outcomes, each with a clear completion condition. Keep focused verification with the change. Separate it only for an explicit requirement or a distinct risk such as integration across components.

## Read selectively
Start with known files, symbols and prior results. Search for unknown locations and read enough surrounding code to understand dependencies. Batch related lookups when possible. Read a whole file when the task needs that context.

Reuse reliable evidence, including confirmed writes and delegated results. Check again when details are missing, a result is uncertain, the source changed or the user requested a fresh check. Ask delegates for changes, checks, results and gaps.

## Implement and verify
Preserve unrelated work and follow existing patterns. Make the smallest coherent change. Check prerequisites before relying on a tool or dependency. A successful write confirms content only. Use focused code checks and relevant existing unit or integration tests.

Browser interaction tests, browser end-to-end tests, UI or responsive audits and new test infrastructure require an explicit request for that work. Building a responsive product alone does not authorize them. This limit also covers substitute DOM mocks, browser simulations and interaction harnesses. Leave unrequested browser checks out of completion criteria.

Trace failures to the product, test or environment before making corrections. Preserve valid checks. Report changes, checks run, results and any gaps in required verification.
`,
});

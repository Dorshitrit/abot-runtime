import type { KnowledgeSkillDefinition } from "../store.js";

export const ABOT_STUDIO_SKILL: KnowledgeSkillDefinition = Object.freeze({
  skillId: "abot-studio",
  name: "ABot Studio",
  discoveryName: "Automation Builder (ABot Studio)",
  description: "Build, edit and validate automation workflows with connected steps, tools and reusable agents. For scheduling a future chat request, use schedules.",
  content: `# ABot Studio

## Choose the right tool
Use schedules when the user wants a request answered in chat at a future time or on a recurring schedule. Use ABot Studio when the user wants to build, edit, validate or explain an automation workflow or a reusable agent. A workflow may have a scheduled trigger. A time or recurrence alone does not request a workflow.

## Design the workflow
Identify the inputs, requested result, destination and any requested trigger. Clarify missing choices that affect the design. Use tool steps for concrete operations and agent steps for judgment. Preserve the selected models and tools.

Connect each input to its producer explicitly. Choose text, structured fields or file references to match what the next step needs. Define each agent's task and output. Use parallel branches for independent work and connect their results to the joining step.

## Build the draft
Use browse_catalog to find missing references and prepare_draft for the relevant schemas and authoring rules. Use automation_builder for connected changes. For edits, use the saved draft and revision from the latest receipt or read the current draft if needed. Preserve unrelated steps. Resolve validation errors or stale revisions before retrying.

Save a reusable agent from an existing draft step. When reusing one, select its exact revision, reconnect its inputs and verify the step in the new draft. Prior permissions do not carry over.

## Check the result
Verify bindings, joins, file lifetimes and requested outputs. Report the saved identity, revision and validation status. Validation alone cannot confirm a successful run. The user controls publication, permissions and execution.
`,
});

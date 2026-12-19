import { AGENT_NOTES_LIMIT } from "../../../agent-database/notes.js";
import { CORE_TOOL_CONTRACTS } from "../core-tool-contracts.js";
import type { ReferenceTextAction, RepresentedWrite } from "../tool-availability.js";

/** This shortcut owns only the summary. Details and ordinary tables still use discovery. */
export const summaryAction: ReferenceTextAction = Object.freeze({
  name: "update_notes",
  toolName: CORE_TOOL_CONTRACTS.agentTables.name,
  operationId: "manage_tables",
  field: "notes",
  maxCharacters: AGENT_NOTES_LIMIT,
  description: "Replace your Agent Notes summary for future conversations with this complete updated text. " +
    "Keep it concise and preserve other relevant facts.",
  guidance: "Tables are your shared workspace with the user. Use manage_tables for new ongoing lists ('Manage my groceries') " +
    "and evolving records ('Track hotels for our trip'). Use read_tables when relevant. Discover missing operations via search_tools. " +
    "Update an existing list in place. Honor explicit or conversation-established targets. Otherwise check likely sources including files, even with a matching table. " +
    "A table name or schema alone is insufficient. If unsure, missing or several fit, ask one focused question in blocked.response before any write. " +
    "Never create a substitute. Use Agent Notes for personal continuity and ongoing priorities. " +
    "Compare the user's message with agent_notes_v1.notes. Proactively use update_notes before replying for new or changed personal facts, " +
    "stable preferences or where to resume work. Skip temporary details and anything the user wants kept out. " +
    "Preserve unrelated facts. No guesses, instructions or commentary. Assess memoryCandidates independently.",
  controls: (notes: string) => ({ operation: "notes", argumentsJson: JSON.stringify({ notes }) }),
});

/** A details edit, an older revision or a different summary still needs its own evidence. */
export function representedSummaryWrite(notes: string, revision: number): RepresentedWrite {
  const { operationId, toolName, field } = summaryAction;
  const expected = summaryAction.controls(notes);
  return {
    operationId, toolName, field, control: "argumentsJson",
    matches(controls, output) {
      return controls.operation === expected.operation && controls.argumentsJson === expected.argumentsJson &&
        output === JSON.stringify({ changed: 1, revision });
    },
  };
}

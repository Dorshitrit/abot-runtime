import { createContextReader, createFileStore, type FileStoreOptions } from "./file-store.js";
import { createTableService, replayAgentChange } from "./service.js";
import { changeTableAccess, readTableAccess, requireTableAccess } from "./access.js";
import { currentNotes } from "./notes.js";
import { sharedPersonalization, type NotesReader } from "./note-preferences.js";
import { TableError } from "./contracts.js";
import { fields } from "./validation.js";

export { TableError, type AgentNotes, type AgentPreferences } from "./contracts.js";
export { AGENT_NOTES_LIMIT, AGENT_NOTES_DETAILS_LIMIT } from "./notes.js";
export type { TableAccess } from "./access.js";
export type { FileStoreOptions } from "./file-store.js";

export function createAgentDatabase(options: FileStoreOptions) {
  const scope = { ...options };
  const service = createTableService(createFileStore(scope));
  async function change(input: unknown) {
    if (!input || typeof input !== "object" || !("privateAtRevision" in input)) return service.change(input);
    const { privateAtRevision, ...draft } = fields(input, ["kind", "privateAtRevision", "expectedRevision", "requestId", "preferences"]);
    if (draft.kind !== "notes") throw new TableError("invalid_private_change", "Only preferences can be saved this way.");
    // Check the observed access state under the same lock as the write, including retries.
    const privateStore = createFileStore(scope, undefined, async () => {
      const access = await readTableAccess(scope);
      if (access.enabled || access.revision !== privateAtRevision)
        throw new TableError("table_access_changed", "Access changed elsewhere. Check Tables access and try again.", 409);
    });
    return createTableService(privateStore).change(draft);
  }
  return {
    query: service.query,
    change,
    access: () => readTableAccess(scope),
    changeAccess: async (input: unknown) => changeTableAccess(scope, input),
  };
}

/** The agent never receives settings operations. Its authority is bound to one opt-in. */
export function createAgentTableAccess(options: FileStoreOptions, expectedRevision: number) {
  const scope = { ...options };
  const check = () => requireTableAccess(scope, expectedRevision);
  const store = createFileStore(scope, undefined, check);
  return {
    ...createTableService(store, Date.now, "agent"),
    context: createContextReader(scope, check),
    async personalization(reader: NotesReader) {
      return sharedPersonalization(reader, currentNotes(await store.read()));
    },
    /** Resolve both flags under one grant without caching names or journal text. */
    async presence() {
      const snapshot = await store.read();
      const { notes, details } = currentNotes(snapshot);
      return {
        hasActiveTables: snapshot.tables.some(table => !table.deletedAt),
        hasAgentNotes: Boolean(notes.trim() || details.trim()),
      };
    },
    replay: (requestId: string, logicalDigest: string) => replayAgentChange(store, requestId, logicalDigest),
  };
}

export type AgentTableAccess = ReturnType<typeof createAgentTableAccess>;

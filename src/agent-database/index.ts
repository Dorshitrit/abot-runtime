import { createContextReader, createFileStore, type FileStoreOptions } from "./file-store.js";
import { createTableService, replayAgentChange } from "./service.js";
import { changeTableAccess, readTableAccess, requireTableAccess } from "./access.js";
import { currentNotes } from "./notes.js";

export { TableError, type AgentNotes } from "./contracts.js";
export { AGENT_NOTES_LIMIT, AGENT_NOTES_DETAILS_LIMIT } from "./notes.js";
export type { TableAccess } from "./access.js";
export type { FileStoreOptions } from "./file-store.js";

export function createAgentDatabase(options: FileStoreOptions) {
  const scope = { ...options };
  const service = createTableService(createFileStore(scope));
  return {
    query: service.query,
    change: (input: unknown) => service.change(input),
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

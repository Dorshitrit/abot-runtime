// Bundled adapters keep the failure category across waits, never the host's error or path.
const messages = {
  sandbox_sync_original_changed: "A file changed while the command ran. No changes were applied to the work folder.",
  sandbox_sync_checkpoint_limit: "The restore point exceeds the limit of 1 MiB per file or 16 MiB per command. No changes were applied to the work folder.",
  sandbox_sync_checkpoint_unavailable: "ABot could not save a complete restore point. No changes were applied to the work folder.",
  sandbox_sync_publication_changed: "A file changed during sync. Check the work folder for earlier changes that may already have been applied.",
};

export type WorkFolderFailure = keyof typeof messages;

export function isWorkFolderFailure(reason: unknown): reason is WorkFolderFailure {
  return typeof reason === "string" && Object.hasOwn(messages, reason);
}

export function workFolderFailureMessage(reason: unknown): string | undefined {
  return isWorkFolderFailure(reason) ? messages[reason] : undefined;
}

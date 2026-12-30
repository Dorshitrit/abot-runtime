import { hostOperationTraceDetails, knownHostFailureCode } from "./operation-diagnostics.js";

declare const __ABOT_COMPANION_SANDBOX_GUEST__: string | undefined;
type CommandStage = "acquire" | "start" | "execution" | "writeback";

// A prefix is not a safety boundary. Only exact identifiers can reach the trace.
const commandCodes = new Set([
  "EEXIST", "EBUSY", "ENOTEMPTY", "ENOTDIR", "EISDIR", "ETIMEDOUT", "EPIPE",
  "sandbox_guest_unavailable", "sandbox_guest_platform_unsupported", "sandbox_preparation_busy",
  "sandbox_auto_update_unavailable", "wsl_guest_missing", "windows_tools_missing",
  "sandbox_guest_execution_failed", "sandbox_project_source_changed", "sandbox_session_changed",
  "sandbox_session_unavailable", "sandbox_workspace_staging_failed", "sandbox_workspace_changed",
  "sandbox_workspace_root_changed", "sandbox_workspace_protected_root", "sandbox_workspace_cwd_unavailable",
  "sandbox_workspace_file_limit", "sandbox_workspace_byte_limit", "sandbox_workspace_entry_limit",
  "sandbox_workspace_depth_limit", "sandbox_workspace_manifest_omitted", "sandbox_workspace_incomplete",
  "sandbox_sync_destination_omitted", "sandbox_sync_directory_not_empty", "sandbox_sync_parent_changed",
  "sandbox_sync_parent_missing", "sandbox_sync_link", "sandbox_sync_path", "sandbox_sync_rename",
  "sandbox_sync_windows_file", "sandbox_sync_unknown_file", "sandbox_sync_ignored",
  "sandbox_sync_checkpoint_limit", "sandbox_sync_checkpoint_unavailable", "sandbox_sync_original_changed",
  "sandbox_sync_publication_changed",
  "sandbox_review_source_changed", "sandbox_review_target_changed", "sandbox_review_omitted_path",
  "sandbox_review_path", "sandbox_review_ignored", "sandbox_review_storage_full",
  "directory_authority_changed", "directory_authority_timeout", "directory_authority_protocol_error",
]);

function commandFailureCode(value: unknown, setupMessages?: Readonly<Record<string, string>>) {
  if (typeof value !== "string") return;
  if (commandCodes.has(value)) return value;
  if (setupMessages && Object.hasOwn(setupMessages, value)) return value;
  return knownHostFailureCode(value);
}

function isCommandCancellation(error: NodeJS.ErrnoException): boolean {
  if (error.name === "AbortError" || error.code === "ABORT_ERR") return true;
  if (error.code === "directory_authority_aborted") return true;
  return error.message === "sandbox_bridge_cancelled" || error.message === "sandbox_workspace_aborted";
}

/** Local diagnostics only. Never forward a command, error object, nested cause or workspace. */
export async function traceSandboxFailure(
  stage: CommandStage, error: unknown, requestId?: string, setupMessages?: Readonly<Record<string, string>>,
): Promise<void> {
  try {
    const failure: NodeJS.ErrnoException | undefined = error instanceof Error ? error : undefined;
    if (failure && isCommandCancellation(failure)) return;
    // Keep the import inside the build-time condition so the companion omits Runtime config.
    const logger = typeof __ABOT_COMPANION_SANDBOX_GUEST__ === "string"
      ? undefined : await import("../../observability/debug-logger.js");
    if (!logger) return;
    const code = commandFailureCode(failure?.code, setupMessages) ?? commandFailureCode(failure?.message, setupMessages) ?? "unknown";
    const correlation = typeof requestId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(requestId) ? {requestId} : {};
    logger.traceDebug("runtime.command_sandbox", "command.failed", {
      ...correlation, stage, code, ...hostOperationTraceDetails(error),
    });
  } catch {
    // Diagnostics must never change the command failure.
  }
}

const publicCodes = new Set([
  "sandbox_auto_update_unavailable", "sandbox_setup_busy", "sandbox_commands_active",
  "wsl_update_required", "wsl2_required", "wsl_guest_stopped", "wsl_policy_required", "sandbox_helper_update_required", "sandbox_update_verification_pending",
]);

export function sandboxWorkerError(value: unknown): string {
  const code = value instanceof Error ? value.message : value;
  return typeof code === "string" && publicCodes.has(code) ? code : "sandbox_windows_worker_failed";
}

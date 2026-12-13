import { test } from "vitest";

const reasons = new Set([
  "windows_access_timeout", "windows_verifier_failed", "windows_acl_denied",
  "windows_reparse_point", "windows_directory_rename_failed", "windows_directory_cleanup_failed",
]);

// Vitest's JSON report omits the string cause. Never forward arbitrary child output.
export function persistenceFailure(error: unknown): unknown {
  if (error instanceof Error && error.message === "local_runtime_directory_not_private" &&
      typeof error.cause === "string" && reasons.has(error.cause)) {
    return new Error(`${error.message} (${error.cause})`, { cause: error });
  }
  return error;
}

export function testPersistence(name: string, run: () => Promise<void>, timeout?: number): void {
  // A fresh store and a second instance require multiple independent 10s Windows ACL checks.
  test(name, async () => {
    try { await run(); }
    catch (error) { throw persistenceFailure(error); }
  }, process.platform === "win32" ? 30_000 : timeout);
}

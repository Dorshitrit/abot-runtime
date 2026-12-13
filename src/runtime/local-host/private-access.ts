import type { Stats } from "node:fs";
import { verifyWindowsPrivateAccess } from "./windows-private-access.js";

export async function assertPrivateRuntimeAccess(
  path: string,
  stat: Stats,
  errorCode: string,
  newlyCreatedDirectory = false,
): Promise<void> {
  if (process.platform === "win32")
    return assertWindowsRuntimeAccess(path, errorCode, newlyCreatedDirectory);
  if ((stat.mode & 0o077) !== 0) throw new Error(errorCode);
  if (process.getuid?.() !== stat.uid) throw new Error(errorCode);
}

// Keep the caller's public message. Never retain the helper command, paths or stderr.
export async function assertWindowsRuntimeAccess(
  path: string, errorCode: string, create: boolean,
): Promise<void> {
  try {
    await verifyWindowsPrivateAccess(path, create);
  } catch (error) {
    throw new Error(errorCode, { cause: windowsAccessFailure(error) });
  }
}

function windowsAccessFailure(error: unknown): string {
  if (!(error instanceof Error)) return "windows_verifier_failed";
  if (error.cause === "windows_access_timeout") return "windows_access_timeout";
  if (didPowerShellTimeOut(error)) return "windows_access_timeout";
  const code = "code" in error ? error.code : undefined;
  if (code === 2) return "windows_reparse_point";
  if (code === 3 || code === 4 || code === 5) return "windows_acl_denied";
  return "windows_verifier_failed";
}

// execFile's only kill source here is its deadline. Buffer overflow has a non-null code.
function didPowerShellTimeOut(error: Error): boolean {
  const failure = error as Partial<{ killed: boolean; code: unknown; signal: string }>;
  return failure.killed === true && failure.code === null && failure.signal === "SIGTERM";
}

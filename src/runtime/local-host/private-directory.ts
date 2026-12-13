import { lstat, mkdir, mkdtemp, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { assertPrivateRuntimeAccess, assertWindowsRuntimeAccess } from "./private-access.js";

export async function ensurePrivateRuntimeDirectory(
  directory: string,
): Promise<void> {
  if (process.platform === "win32")
    await installWindowsPrivateDirectory(directory);
  else await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("local_runtime_directory_not_private");
  await assertPrivateRuntimeAccess(
    directory,
    stat,
    "local_runtime_directory_not_private",
  );
}

async function installWindowsPrivateDirectory(
  directory: string,
): Promise<void> {
  if (await hasExistingPath(directory)) return;
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(
    join(parent, `.${basename(directory)}.private-`),
  );
  try {
    await assertWindowsRuntimeAccess(temporary, "local_runtime_directory_not_private", true);
    await publishPrivateDirectory(temporary, directory);
  } catch (error) {
    // A secondary cleanup failure must not replace a verifier or publication failure.
    await rmdir(temporary).catch(() => {});
    throw error;
  }
  await rmdir(temporary).catch((error) => {
    if (isMissingPath(error)) return;
    throw new Error("local_runtime_directory_not_private", { cause: "windows_directory_cleanup_failed" });
  });
}

async function publishPrivateDirectory(temporary: string, directory: string): Promise<void> {
  try {
    await rename(temporary, directory);
  } catch {
    // A concurrent creator may win. Always verify the installed directory independently.
    if (await hasExistingPath(directory).catch(() => false)) return;
    throw new Error("local_runtime_directory_not_private", { cause: "windows_directory_rename_failed" });
  }
}

async function hasExistingPath(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw error;
  }
}

function isMissingPath(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT";
}

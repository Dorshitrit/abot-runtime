import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import {
  isWindowsLockObservationDenial,
  rethrowLockObservationError,
} from "./lock-path-observation.js";

const WINDOWS_OWNER_OPEN_RECHECK_MS = 10;

function lockOwnerOpenError(code: "ELOOP" | "EAGAIN"): Error {
  return Object.assign(new Error("Memory lock owner is not a stable regular file."), {
    code,
  });
}

function hasSameRegularOwnerIdentity(
  before: BigIntStats,
  current: BigIntStats,
): boolean {
  if (!current.isFile()) return false;
  if (current.dev !== before.dev) return false;
  return current.ino === before.ino;
}

async function openObservedLockOwner(
  path: string,
  flags: number,
  before: BigIntStats,
): Promise<FileHandle> {
  let retried = false;
  for (;;) {
    try {
      return await open(path, flags);
    } catch (error) {
      if (!isWindowsLockObservationDenial(error)) throw error;
      // A concurrent release can leave the name visible while Windows denies open.
      // Give it one interval to settle, then retry only the same regular file.
      if (!retried) await delay(WINDOWS_OWNER_OPEN_RECHECK_MS);
      const named = await lstat(path, { bigint: true });
      if (!hasSameRegularOwnerIdentity(before, named)) {
        throw lockOwnerOpenError("EAGAIN");
      }
      if (retried) throw error;
      retried = true;
    }
  }
}

/**
 * Preserve atomic no-follow where Node supports it. On Windows, verify the
 * named regular file and opened handle before accepting any owner record.
 * This guards lock ownership; it is not a general filesystem sandbox.
 */
export async function openLockOwnerFile(path: string): Promise<FileHandle> {
  const before = await lstat(path, { bigint: true }).catch(
    (error) => rethrowLockObservationError(path, error),
  );
  if (!before.isFile()) throw lockOwnerOpenError("ELOOP");
  const noFollow = constants.O_NOFOLLOW;
  const flags = typeof noFollow === "number"
    ? constants.O_RDONLY | noFollow
    : constants.O_RDONLY;
  const handle = await openObservedLockOwner(path, flags, before);
  try {
    const opened = await handle.stat({ bigint: true });
    const named = await lstat(path, { bigint: true });
    if (!hasSameRegularOwnerIdentity(before, opened)) {
      throw lockOwnerOpenError("EAGAIN");
    }
    if (!hasSameRegularOwnerIdentity(before, named)) {
      throw lockOwnerOpenError("EAGAIN");
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    // Closing our handle can complete a Windows pending deletion.
    return rethrowLockObservationError(path, error);
  }
}

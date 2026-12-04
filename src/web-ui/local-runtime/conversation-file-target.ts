import {
  constants,
  fstatSync,
  lstatSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolFileOutputReceipt } from "../../capabilities/file-output-presentation.js";
import type { ResolvedRuntimeToolPath } from "../../capabilities/tool-types.js";
import type { RuntimePaths } from "../../runtime/ports.js";
import { createRuntimeToolPathResolver } from "../../runtime/capabilities/runtime-target-path.js";
import { readFileOutputRootId } from "../../runtime/capabilities/file-output-root-identity.js";
import { ConversationFileError } from "./conversation-file-format.js";

function unavailable(): never {
  throw new ConversationFileError(
    "conversation_file_unavailable",
    404,
    "This file is no longer available in its original location.",
  );
}

function changedRoot(): never {
  throw new ConversationFileError(
    "conversation_file_root_changed",
    409,
    "The configured location changed. This earlier file cannot be opened here.",
  );
}

function changedFile(): never {
  throw new ConversationFileError(
    "conversation_file_changed",
    409,
    "The file changed while it was being read. Open it again to see the current content.",
  );
}

async function assertRecordedRootIdentity(
  receipt: ToolFileOutputReceipt,
  canonicalRoot: string,
  forReveal: boolean,
): Promise<void> {
  let currentRootId: string;
  try {
    currentRootId = readFileOutputRootId(receipt.location, canonicalRoot, forReveal);
  } catch {
    return changedRoot();
  }
  if (currentRootId !== receipt.rootId) changedRoot();
}

async function resolveRecordedFile(
  receipt: ToolFileOutputReceipt,
  paths: RuntimePaths,
  forReveal: boolean,
): Promise<ResolvedRuntimeToolPath> {
  const resolver = createRuntimeToolPathResolver(paths);
  const options = { allowedLocations: [receipt.location], requirePath: true };
  let root: ResolvedRuntimeToolPath;
  try {
    root = resolver.resolve(
      receipt.location === "workspace" ? "workspace" : ".",
      options,
    );
  } catch {
    return changedRoot();
  }
  await assertRecordedRootIdentity(receipt, root.rootPath, forReveal);
  let target: ResolvedRuntimeToolPath;
  try {
    target = resolver.resolve(
      resolve(root.rootPath, receipt.relativePath),
      options,
    );
  } catch {
    return unavailable();
  }
  if (target.location !== receipt.location) unavailable();
  if (target.relativePath !== receipt.relativePath) unavailable();
  if (target.logicalPath !== receipt.logicalPath) unavailable();
  if (target.rootPath !== root.rootPath) changedRoot();
  return target;
}

function isContainedFile(root: string, path: string): boolean {
  const value = relative(root, path);
  if (!value || isAbsolute(value)) return false;
  if (value === "..") return false;
  return !value.startsWith(".." + sep);
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  if (left.dev !== right.dev) return false;
  return left.ino === right.ino;
}

function sameFileVersion(left: BigIntStats, right: BigIntStats): boolean {
  if (!sameFileIdentity(left, right)) return false;
  if (left.size !== right.size) return false;
  if (left.mtimeNs !== right.mtimeNs) return false;
  return left.ctimeNs === right.ctimeNs;
}

async function assertOpenedFileAuthority(
  target: ResolvedRuntimeToolPath,
  opened: BigIntStats,
  receipt: ToolFileOutputReceipt,
  forReveal: boolean,
): Promise<void> {
  const root = await realpath(target.rootPath);
  await assertRecordedRootIdentity(receipt, root, forReveal);
  const canonicalPath = await realpath(target.absolutePath);
  if (!isContainedFile(root, canonicalPath)) unavailable();
  const current = await stat(canonicalPath, { bigint: true });
  if (!current.isFile()) unavailable();
  if (!sameFileIdentity(opened, current)) changedFile();
}

export type OpenedConversationFile = {
  target: ResolvedRuntimeToolPath;
  handle: FileHandle;
  stats: BigIntStats;
  assertCurrent: () => Promise<void>;
  assertCurrentForNativeOpen: () => void;
};

/** Keeps the recorded file descriptor alive for the complete caller operation. */
export async function withConversationFileTarget<T>(
  receipt: ToolFileOutputReceipt,
  paths: RuntimePaths,
  action: (file: OpenedConversationFile) => Promise<T>,
  {forReveal = false}: {forReveal?: boolean} = {},
): Promise<T> {
  let handle: FileHandle | undefined;
  try {
    const target = await resolveRecordedFile(receipt, paths, forReveal);
    const windowsReveal = process.platform === "win32" && forReveal;
    if (!windowsReveal && typeof constants.O_NOFOLLOW !== "number")
      throw new ConversationFileError(
        "conversation_file_platform_unsupported",
        415,
        "This platform cannot safely open a file preview.",
      );
    // Windows has no O_NOFOLLOW. Check the canonical regular file before opening
    // and match its handle before a reveal caller can read or dispatch anything.
    let expected: BigIntStats | undefined;
    if (windowsReveal) {
      if (!/^[a-z]:\\/i.test(target.absolutePath) || /[:<>|"?*]/u.test(target.absolutePath.slice(3)) ||
          await realpath(target.absolutePath) !== target.absolutePath) unavailable();
      expected = await lstat(target.absolutePath, { bigint: true });
      if (!expected.isFile() || expected.ino <= 0n) unavailable();
    }
    handle = await open(
      target.absolutePath,
      windowsReveal ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const openedHandle = handle;
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || (expected && !sameFileVersion(expected, before))) unavailable();
    if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) unavailable();
    await assertOpenedFileAuthority(target, before, receipt, forReveal);
    return await action({
      target,
      handle,
      stats: before,
      assertCurrent: async () => {
        const after = await openedHandle.stat({ bigint: true });
        if (!sameFileVersion(before, after)) changedFile();
        const currentTarget = await resolveRecordedFile(receipt, paths, forReveal);
        if (currentTarget.absolutePath !== target.absolutePath) unavailable();
        await assertOpenedFileAuthority(target, after, receipt, forReveal);
      },
      assertCurrentForNativeOpen: () => {
        assertNativeFileDispatchAuthority(
          target,
          openedHandle.fd,
          before,
          receipt,
          paths,
          forReveal,
        );
      },
    });
  } catch (error) {
    if (error instanceof ConversationFileError) throw error;
    return unavailable();
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** No await is allowed between this pathname check and native command dispatch. */
function assertNativeFileDispatchAuthority(
  target: ResolvedRuntimeToolPath,
  fd: number,
  before: BigIntStats,
  receipt: ToolFileOutputReceipt,
  paths: RuntimePaths,
  forReveal: boolean,
): void {
  const resolver = createRuntimeToolPathResolver(paths);
  const current = resolver.resolve(target.absolutePath, {
    allowedLocations: [receipt.location],
    requirePath: true,
  });
  if (current.rootPath !== target.rootPath) changedRoot();
  if (current.relativePath !== receipt.relativePath) unavailable();
  const root = realpathSync(current.rootPath);
  if (readFileOutputRootId(receipt.location, root, forReveal) !== receipt.rootId)
    changedRoot();
  const canonicalPath = realpathSync(current.absolutePath);
  if (!isContainedFile(root, canonicalPath)) unavailable();
  const opened = fstatSync(fd, { bigint: true });
  if (!sameFileVersion(before, opened)) changedFile();
  if (!lstatSync(current.absolutePath).isFile()) unavailable();
  const currentFile = statSync(canonicalPath, { bigint: true });
  if (!currentFile.isFile()) unavailable();
  if (!sameFileVersion(opened, currentFile)) changedFile();
}

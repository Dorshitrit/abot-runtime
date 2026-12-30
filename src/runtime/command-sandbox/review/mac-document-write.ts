import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdtemp, open, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileStatVersion } from "../../../shared/file-stat-version.js";
import { capturedIdentity, sameWorkspaceIdentity } from "../workspace/contracts.js";
import { digest, parentPath, verifyDirectory, type Original, type Proposal, type ReviewedFile } from "./contracts.js";
import { macDocumentAttributes, copyMacDocumentAttributes, requirePlainMacPermissions, requirePreservableMetadata,
  sameMacDocumentAttributes } from "./mac-document-attributes.js";
import { inspectMacDocumentTracking } from "./mac-document-tracking.js";
import { SandboxRenameNotCommittedError } from "./rename.js";
import { renamePosixReviewedFile } from "./rename-posix.js";

const noFollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | noFollow;
const newFileFlags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow;

function cleanupWarning() {
  process.emitWarning("Could not clean up private macOS document staging.", {code: "ABOT_SANDBOX_CLEANUP_FAILED"});
}

function sameObject(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino > 0n && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function assertOriginal(stat: BigIntStats, expected: Original) {
  if (!stat.isFile() || stat.nlink !== 1n || !sameWorkspaceIdentity(capturedIdentity(stat), expected))
    throw new Error("sandbox_review_target_changed");
  requirePreservableMetadata(stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o7000n) === 0n);
}

async function verifyFileContents(handle: FileHandle, original: Original) {
  assertOriginal(await handle.stat({bigint: true}), original);
  requirePreservableMetadata(Number.isSafeInteger(original.size) && original.size >= 0 && original.size <= 1_048_576);
  const data = Buffer.alloc(original.size);
  let offset = 0;
  while (offset < data.length) {
    const {bytesRead} = await handle.read(data, offset, data.length - offset, offset);
    if (!bytesRead) throw new Error("sandbox_review_target_changed");
    offset += bytesRead;
  }
  if (digest(data) !== original.sha256) throw new Error("sandbox_review_target_changed");
  assertOriginal(await handle.stat({bigint: true}), original);
}

/** macOS can expose different metadata views through a path and a held vnode. Require agreement on one stable file. */
async function boundDocumentAttributes(file: FileHandle, path: string, signal?: AbortSignal) {
  const initial = await file.stat({bigint: true});
  const expected = capturedIdentity(initial);
  const verifyBinding = async () => {
    const versions = await Promise.all([file.stat({bigint: true}), lstat(path, {bigint: true})]);
    for (const stat of versions) {
      if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== initial.uid || stat.gid !== initial.gid ||
          stat.mode !== initial.mode || !sameWorkspaceIdentity(capturedIdentity(stat), expected))
        throw new Error("sandbox_review_target_changed");
    }
  };
  await verifyBinding();
  const [held, named] = await Promise.allSettled([
    macDocumentAttributes(file, signal), macDocumentAttributes(file, signal, path),
  ]);
  await verifyBinding();
  signal?.throwIfAborted();
  if (held.status === "rejected") throw held.reason;
  if (named.status !== "fulfilled" || !exactAttributes(held.value, named.value)) throw new Error("sandbox_review_metadata_unverified");
  return held.value;
}

function exactAttributes(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>) {
  if (left.size !== right.size) return false;
  for (const [name, value] of left) if (right.get(name) !== value) return false;
  return true;
}

/** The rename receipt proves publication. Only a matching read from its final name proves the writeback. */
async function verifyPublishedDocument(path: string, staged: BigIntStats, content: string, checkLocation: () => Promise<void>,
  verifyAttributes: (file: FileHandle, path: string) => Promise<void>, expectedDocumentId: number | null, signal?: AbortSignal) {
  try {
    await checkLocation();
    const published = await open(path, constants.O_RDONLY | noFollow);
    try {
      const held = await published.stat({bigint: true});
      requirePreservableMetadata(sameObject(held, staged) && held.isFile() && held.nlink === 1n &&
        held.uid === staged.uid && held.gid === staged.gid && held.mode === staged.mode &&
        held.size === BigInt(Buffer.byteLength(content)));
      const expected = {...capturedIdentity(held), sha256: digest(content)};
      await verifyFileContents(published, expected);
      await verifyAttributes(published, path);
      requirePreservableMetadata(await inspectMacDocumentTracking(published, path, signal) === expectedDocumentId);
      await requirePlainMacPermissions(path, "file", signal, expectedDocumentId === null ? 0 : 64);
      await checkLocation();
      assertOriginal(await lstat(path, {bigint: true}), expected);
    } finally { await published.close().catch(cleanupWarning); }
  } catch (cause) {
    // The name was already replaced. Leave its journal uncertain and disallow replay or a patch-only claim.
    throw new Error("sandbox_review_published_result_unverified", {cause});
  }
}

async function unlinkOwned(path: string, held: BigIntStats) {
  const current = await lstat(path, {bigint: true}).catch(() => undefined);
  if (current && sameObject(current, held)) await unlink(path);
}

/** Executed only in the helper whose cwd the kernel binds to the inherited parent fd. */
export async function confirmIssuedProvenance(expectedHex: string) {
  const fs = require("node:fs") as typeof import("node:fs");
  const crypto = require("node:crypto") as typeof import("node:crypto");
  const cp = require("node:child_process") as typeof import("node:child_process");
  const parent = fs.fstatSync(3, {bigint: true});
  const uid = BigInt(process.getuid!());
  const name = ".abot-provenance-" + crypto.randomUUID();
  const file = fs.openSync(name, "wx+", 0o600);
  try {
    const initial = fs.fstatSync(file, {bigint: true});
    const sameWitness = (stat: import("node:fs").BigIntStats) => initial.dev === stat.dev && initial.ino > 0n &&
      initial.ino === stat.ino && initial.birthtimeNs === stat.birthtimeNs;
    const boundVersion = () => {
      const held = fs.fstatSync(file, {bigint: true});
      const named = fs.lstatSync(name, {bigint: true});
      for (const stat of [held, named]) {
        if (!sameWitness(stat) || !stat.isFile() || stat.uid !== uid || stat.gid !== parent.gid ||
            stat.nlink !== 1n || stat.size !== 0n || (stat.mode & 0o7777n) !== 0o600n)
          throw new Error("sandbox_review_metadata_unverified");
      }
      if (held.ctimeNs === named.ctimeNs) return held.ctimeNs;
    };
    try {
      const observe = (args: string[]) => cp.execFileSync("/usr/bin/xattr", [...args, "/dev/fd/3"], {
        env: {LC_ALL: "C"}, stdio: ["ignore", "pipe", "ignore", file], timeout: 2500, killSignal: "SIGKILL", maxBuffer: 8192, encoding: "utf8",
      });
      // macOS can attach provenance just after creation on Desktop. Two reads must cover one stable version.
      let previous: {version: bigint; hex: string} | undefined;
      for (let attempt = 0; attempt < 5; attempt++) {
        const before = boundVersion();
        const present = observe(["-s"]).split("\n").includes("com.apple.provenance");
        const hex = present ? observe(["-psx", "com.apple.provenance"]).replace(/\s+/gu, "").toLowerCase() : "";
        const after = boundVersion();
        if (present && !/^(?:[0-9a-f]{2})+$/u.test(hex)) throw new Error("sandbox_review_metadata_unverified");
        if (before !== undefined && before === after && present) {
          if (previous?.version === before && previous.hex === hex) return hex === expectedHex;
          previous = {version: before, hex};
        } else previous = undefined;
        if (attempt < 4) await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
      throw new Error("sandbox_review_metadata_unverified");
    } finally { if (sameWitness(fs.lstatSync(name, {bigint: true}))) fs.unlinkSync(name); }
  } finally { fs.closeSync(file); }
}

async function freshWitness(parentPath: string, parent: FileHandle, expected: string, signal?: AbortSignal) {
  const verified = await runDirectoryAuthorityTask({directoryPath: parentPath, directoryFd: parent.fd,
    task: confirmIssuedProvenance, input: expected, signal}).catch(() => {
    signal?.throwIfAborted();
    throw new Error("sandbox_review_metadata_unverified");
  });
  requirePreservableMetadata(verified);
  return new Map([["com.apple.provenance", expected]]);
}

/** Staging and the provenance witness have fixed host ownership. Untrusted group/other writers or ACLs use the patch path. */
export async function requirePrivateStagingParent(directory: string, parent: FileHandle, signal?: AbortSignal) {
  const held = await parent.stat({bigint: true});
  requirePreservableMetadata(sameObject(held, await lstat(directory, {bigint: true})) && held.isDirectory() &&
    held.uid === BigInt(process.getuid!()) && (held.mode & 0o022n) === 0n);
  return [held.uid, held.gid, held.mode, await requirePlainMacPermissions(directory, "parent", signal)].join("/");
}

export async function applyMacDocumentEdit(proposal: Pick<Proposal, "sourceRoot" | "rootIdentity">,
  file: Pick<ReviewedFile, "path" | "parent">, original: Original, content: string,
  starting: (version?: string) => Promise<void>, signal?: AbortSignal): Promise<void> {
  requirePreservableMetadata(process.platform === "darwin" && file.parent && Buffer.byteLength(content) <= 1_048_576);
  const directory = parentPath(proposal.sourceRoot, file);
  const name = basename(file.path);
  const path = join(directory, name);
  const parent = await open(directory, dirFlags);
  try {
    const parentSecurity = await requirePrivateStagingParent(directory, parent, signal);
    const checkLocation = async () => {
      signal?.throwIfAborted();
      await verifyDirectory(proposal.sourceRoot, proposal.rootIdentity);
      await verifyDirectory(directory, file.parent!);
      requirePreservableMetadata(await requirePrivateStagingParent(directory, parent, signal) === parentSecurity);
    };
    await checkLocation();
    const source = await open(path, constants.O_RDONLY | noFollow);
    try {
      await verifyFileContents(source, original);
      const sourceStat = await source.stat({bigint: true});
      const required = await boundDocumentAttributes(source, path, signal);
      const expectedDocumentId = await inspectMacDocumentTracking(source, path, signal);
      await requirePlainMacPermissions(path, "file", signal, expectedDocumentId === null ? 0 : 64);
      const scratchPath = await mkdtemp(join(directory, ".abot-review-"));
      let scratch: FileHandle | undefined;
      let scratchBinding: BigIntStats | undefined;
      try {
        scratchBinding = await lstat(scratchPath, {bigint: true});
        scratch = await open(scratchPath, dirFlags);
        const activeScratch = scratch;
        const scratchStat = await activeScratch.stat({bigint: true});
        requirePreservableMetadata(sameObject(scratchBinding, scratchStat));
        const verifyScratch = async () => {
          requirePreservableMetadata(sameObject(scratchStat, await lstat(scratchPath, {bigint: true})));
          const current = await activeScratch.stat({bigint: true});
          requirePreservableMetadata(current.uid === sourceStat.uid && (current.mode & 0o7777n) === 0o700n);
          await requirePlainMacPermissions(scratchPath, "scratch", signal);
        };
        await verifyScratch();
        const candidatePath = join(scratchPath, "replacement");
        const candidate = await open(candidatePath, newFileFlags, 0o600);
        let newStat: BigIntStats | undefined;
        try {
          newStat = await candidate.stat({bigint: true});
          await verifyScratch();
          requirePreservableMetadata(sameObject(newStat, await lstat(candidatePath, {bigint: true})) && newStat.nlink === 1n);
          await requirePlainMacPermissions(candidatePath, "file", signal);
          await copyMacDocumentAttributes(source, candidate, signal);
          await candidate.writeFile(content, "utf8");
          await candidate.chmod(original.mode);
          await candidate.sync();
          const ready = await candidate.stat({bigint: true});
          let witness = new Map<string, string>();
          const verifyAttributes = async (file: FileHandle, name: string) => {
            const attributes = await boundDocumentAttributes(file, name, signal);
            const added = attributes.get("com.apple.provenance");
            if (!required.has("com.apple.provenance") && added && !witness.size) {
              await checkLocation();
              witness = await freshWitness(directory, parent, added, signal);
            }
            requirePreservableMetadata(sameMacDocumentAttributes(required, attributes, witness));
          };
          await verifyAttributes(candidate, candidatePath);
          requirePreservableMetadata(ready.uid === sourceStat.uid && ready.gid === sourceStat.gid && ready.mode === sourceStat.mode);
          await requirePlainMacPermissions(candidatePath, "file", signal);
          const verifyForCommit = async () => {
            await checkLocation();
            await verifyScratch();
            const reserved = await lstat(candidatePath, {bigint: true});
            requirePreservableMetadata(reserved.isFile() && sameObject(ready, reserved) &&
              ready.ctimeNs === reserved.ctimeNs && ready.mtimeNs === reserved.mtimeNs && reserved.nlink === 1n);
            await verifyFileContents(source, original);
            const named = await lstat(path, {bigint: true});
            assertOriginal(named, original);
            return fileStatVersion(named);
          };
          const confirmed = await renamePosixReviewedFile(scratch.fd, parent.fd, "replacement", name, false, async () => {
            const version = await verifyForCommit();
            await starting(version);
            try {
              const current = await boundDocumentAttributes(source, path, signal);
              if (!exactAttributes(required, current) || await inspectMacDocumentTracking(source, path, signal) !== expectedDocumentId)
                throw new Error("sandbox_review_target_changed");
              await verifyForCommit();
            } catch (error) { throw new SandboxRenameNotCommittedError(error); }
          }, signal, "guard-document", expectedDocumentId);
          if (!confirmed) throw new SandboxRenameNotCommittedError();
          await parent.sync().catch(() => undefined);
          await verifyPublishedDocument(path, ready, content, checkLocation, verifyAttributes, expectedDocumentId, signal);
        } finally {
          try {
            const identity = newStat ?? await candidate.stat({bigint: true}).catch(() => undefined);
            if (identity) await unlinkOwned(candidatePath, identity).catch(cleanupWarning);
          } finally { await candidate.close().catch(cleanupWarning); }
        }
      } finally {
        try {
          const named = await lstat(scratchPath, {bigint: true}).catch(() => undefined);
          if (named && scratchBinding && sameObject(named, scratchBinding)) await rmdir(scratchPath).catch(cleanupWarning);
        } finally { await scratch?.close().catch(cleanupWarning); }
      }
    } finally { await source.close().catch(cleanupWarning); }
  } finally { await parent.close().catch(cleanupWarning); }
}

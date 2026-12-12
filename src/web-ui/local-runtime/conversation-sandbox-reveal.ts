import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { relativeName } from "../../runtime/command-sandbox/bridge/changes.js";
import { digest } from "../../runtime/command-sandbox/review/contracts.js";
import { revealConversationFile } from "./conversation-file-reveal.js";
import { withConversationFileTarget } from "./conversation-file-target.js";
import { sandboxFileDigest, withSandboxFileBytes } from "./conversation-sandbox-file-handle.js";
import { missingFile, type ConversationSandboxScope, type SandboxFileGroup, type SandboxFileRow } from "./conversation-sandbox-files.js";
import { revealTemporarySandboxCopy } from "./conversation-sandbox-reveal-copy.js";

export type SandboxRevealOptions = {platform?: NodeJS.Platform; launch?: (absolutePath: string) => Promise<void>; temporaryDirectory?: string};

export function sandboxRevealTarget(group: SandboxFileGroup, scope: ConversationSandboxScope, row: SandboxFileRow) {
  if (group.receipt.source !== "local" || row.operation === "deleted" || !relativeName(row.path)) return;
  if (row.state === "temporary" && group.receipt.temporary && !scope.session.project) {
    const text = row.retainedText ?? row.snapshot?.after;
    if (typeof text !== "string") return;
    const sha = digest(text);
    if (row.recorded?.sha256 && row.recorded.sha256 !== sha) return;
    return {kind: "copy" as const, sha, text};
  }
  if (group.receipt.temporary || row.state !== "applied") return;
  // A recorded output is verified against this session's own work root, with or without a selected project.
  const original = row.recorded?.fileOutput;
  if (original && row.recorded?.sha256 && original.location === "agent_work" && original.relativePath === row.path)
    return {kind: "output" as const, sha: row.recorded.sha256, original};
  const project = scope.session.project;
  if (!project) return;
  const manifestProject = group.receipt.projectIdentity;
  const review = group.review;
  const authorized = manifestProject?.id === project.id && manifestProject.directory === project.directory ? manifestProject :
    review?.sourceRoot === project.directory && row.snapshot?.status === "applied" ? review.rootIdentity : undefined;
  const sha = row.recorded?.sha256 ?? (typeof row.snapshot?.after === "string" ? digest(row.snapshot.after) : undefined);
  if (sha && authorized && isAbsolute(project.directory))
    return {kind: "project" as const, sha, directory: project.directory, authorized};
}

export async function revealSandboxFile(target: NonNullable<ReturnType<typeof sandboxRevealTarget>>, scope: ConversationSandboxScope,
  row: SandboxFileRow, unique: string, assertCurrent: () => Promise<void>, options?: SandboxRevealOptions) {
  const launch = options?.launch ?? revealConversationFile;
  if (target.kind === "copy")
    return revealTemporarySandboxCopy(unique, row.path, Buffer.from(target.text), assertCurrent, launch, options?.temporaryDirectory);
  if (target.kind === "output") {
    return withConversationFileTarget(target.original, scope.paths, async file => {
      if (file.stats.nlink !== 1n || await sandboxFileDigest(file.handle, file.stats.size) !== target.sha) missingFile();
      await assertCurrent();
      file.assertCurrentForNativeOpen();
      await launch(file.target.absolutePath);
    }, {forReveal: true});
  }
  const path = join(target.directory, row.path);
  const verifyRoot = () => {
    const stat = lstatSync(target.directory, {bigint: true}), expected = target.authorized;
    if (!stat.isDirectory() || stat.ino <= 0n || stat.birthtimeNs <= 0n || realpathSync(target.directory) !== target.directory ||
        String(stat.dev) !== expected.device || String(stat.ino) !== expected.inode || String(stat.birthtimeNs) !== expected.birthtimeNs) missingFile();
  };
  await withSandboxFileBytes(path, sha => sha === target.sha, async check => {
    await assertCurrent();
    check();
    await launch(path);
  }, verifyRoot);
}

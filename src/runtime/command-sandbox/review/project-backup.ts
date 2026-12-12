import type { SessionProject } from "../../../sessions/project-binding.js";
import { saveProjectMutationBackup } from "../../project-checkpoints/mutation-backup.js";
import { runtimeProjectRepository } from "../../projects/repository.js";
import type { Proposal, ReviewedFile, ReviewBackupOwner } from "./contracts.js";

export type ReviewBackupAccess = Readonly<{
  assertSessionLive: (sessionId: string, project: SessionProject) => Promise<void>;
  protectedPaths?: readonly string[];
}>;
export type ReviewBackupContext = Readonly<{owner: ReviewBackupOwner; access?: ReviewBackupAccess}>;

/** The immutable proposal names the session. Only its live host can authorize the backup. */
export async function backUpReviewedOriginal(runtimeDir: string, proposal: Proposal, file: ReviewedFile,
  version: string, access?: ReviewBackupAccess, signal?: AbortSignal): Promise<void> {
  const {backupOwner: owner, sourceRoot, rootIdentity} = proposal;
  if (!file.original || (!owner && sourceRoot === proposal.trustedAgentWorkRoot)) return;
  const project = (await runtimeProjectRepository(runtimeDir).list()).find(project => project.directory === sourceRoot);
  if (!project && !owner && !proposal.selectedProject) return;
  if (!project || !owner || owner.projectId !== project.id || !access) throw new Error("sandbox_review_backup_unavailable");
  await saveProjectMutationBackup({runtimeDir, project, sessionId: owner.sessionId, requestId: owner.requestId,
    path: file.path, expectedSha256: file.original.sha256, expectedVersion: version,
    expectedRootIdentity: JSON.stringify([sourceRoot, rootIdentity.device, rootIdentity.inode, rootIdentity.birthtimeNs]),
    protectedPaths: access.protectedPaths, signal, assertSessionLive: () => access.assertSessionLive(owner.sessionId, project)});
}

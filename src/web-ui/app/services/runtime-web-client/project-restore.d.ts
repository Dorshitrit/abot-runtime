import type { ProjectRestoreService } from "../../../project-changes/restore-service.js";
import type { ProjectChangesRequest } from "./project-changes.js";
type RestoreRequest = ProjectChangesRequest & { agentId?: string };
type PointRequest = RestoreRequest & { pointId: string };
type SelectionRequest = PointRequest & { fileIds: string[] };
export type ProjectRestoreClient = {
  loadRestorePoints(input: RestoreRequest): ReturnType<ProjectRestoreService["list"]>;
  loadRestoreFiles(input: PointRequest): ReturnType<ProjectRestoreService["files"]>;
  previewRestoreFiles(input: SelectionRequest): ReturnType<ProjectRestoreService["preview"]>;
  applyRestoreFiles(input: SelectionRequest & { revision: string }): ReturnType<ProjectRestoreService["apply"]>;
};
export declare function createProjectRestoreRequests(options: {
  requestApi(path: string, options?: RequestInit): Promise<unknown>;
  getConfig?(): Record<string, unknown> | undefined;
}): ProjectRestoreClient;

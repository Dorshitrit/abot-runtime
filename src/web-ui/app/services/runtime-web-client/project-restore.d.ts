import type { ProjectRestoreService } from "../../../project-changes/restore-service.js";
import type { ProjectChangesRequest } from "./project-changes.js";
type PointRequest = ProjectChangesRequest & { pointId: string };
type SelectionRequest = PointRequest & { fileIds: string[] };
export type ProjectRestoreClient = {
  loadRestorePoints(input: ProjectChangesRequest): ReturnType<ProjectRestoreService["list"]>;
  loadRestoreFiles(input: PointRequest): ReturnType<ProjectRestoreService["files"]>;
  previewRestoreFiles(input: SelectionRequest): ReturnType<ProjectRestoreService["preview"]>;
  applyRestoreFiles(input: SelectionRequest & { revision: string }): ReturnType<ProjectRestoreService["apply"]>;
};
export declare function createProjectRestoreRequests(options: {
  requestApi(path: string, options?: RequestInit): Promise<unknown>;
}): ProjectRestoreClient;

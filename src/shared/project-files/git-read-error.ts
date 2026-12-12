export class ProjectChangesError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = "ProjectChangesError";
  }
}
export const PROJECT_GIT_BYTES = 2 * 1024 * 1024;

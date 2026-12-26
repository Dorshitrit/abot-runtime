import { createConversationFilesFeature } from "./conversation-files-feature.js";
import { createProjectChangesFeature } from "./project-changes-feature.js";
import { createConversationView } from "../components/conversation-view.js";
import { createConversationFilePreviewFeature } from "./conversation-file-preview-feature.js";

export function createConversationViewFeature({
  filePreviewClient,
  getFileEnvironmentId,
  getFileSessionId,
  fileRecoveryUrl,
  sparkActions = { createNode: () => null },
  ...viewOptions
}) {
  const {
    dom,
    getActiveRequestId,
    documentRoot = document,
    viewport = window,
  } = viewOptions;
  let projectChanges;
  const getScope = () => ({
    environmentId: getFileEnvironmentId?.(),
    sessionId: getFileSessionId?.(),
    activeRequestId: getActiveRequestId?.(),
  });
  const filePreview = createConversationFilePreviewFeature({
    client: filePreviewClient,
    getScope,
    onBeforeOpen: () => projectChanges?.close(),
    scrollRoot: dom.messagesList,
    documentRoot,
    viewport,
  });
  projectChanges = createProjectChangesFeature({
    client: filePreviewClient, getScope, scrollRoot: dom.messagesList, projectContext: dom.currentProjectContext, documentRoot, viewport,
    onBeforeOpen: filePreview.reset,
    canAutoOpen: () => !filePreview.isOpen(),
  });
  const files = createConversationFilesFeature({ client: filePreviewClient, getScope, filePreview, documentRoot, recoveryUrl:fileRecoveryUrl });
  async function loadCommandResults(requestId, generation) {
    const { environmentId, sessionId } = getScope();
    if (!environmentId || !sessionId) return [];
    const results = await filePreviewClient.loadCommandResults({ environmentId, sessionId, requestId, generation });
    const current = getScope();
    if (current.environmentId !== environmentId || current.sessionId !== sessionId) return [];
    return results;
  }
  return createConversationView({ ...viewOptions, filePreview, projectChanges, files, sparkActions,
    getEnvironmentId: getFileEnvironmentId,
    loadCommandResults: filePreviewClient?.loadCommandResults ? loadCommandResults : undefined });
}

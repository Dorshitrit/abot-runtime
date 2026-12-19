import {
  isImageAttachmentMimeType,
  resolveComposerAttachmentMimeType,
} from "../lib/attachment-policy.js";
import { escapeHtml, textOf } from "../lib/text-format.js";
import { ComposerSubmissionRefused } from "./composer-submission-lifecycle.js";

function isComposerImageAttachment(attachment) {
  return attachment.kind === "image" || isImageAttachmentMimeType(attachment.mimeType);
}

function attachmentSizeLabel(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return "";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return Math.ceil(bytes / 1024) + " KB";
}

export function createComposerAttachmentsController({
  getDraft,
  canDeleteAttachment = () => true,
  dom,
  shell,
  client,
  selectedEnvironmentId,
  selectedModelSupportsImageInput,
  ensureSession,
  onSendStateChange,
  onControlEvent,
  isComposerAvailable = () => true,
  isComposerVisible = () => true,
}) {
  function attachmentSessionId(attachment) {
    const explicitSessionId = textOf(attachment.sessionId).trim();
    if (explicitSessionId) return explicitSessionId;
    return textOf(attachment.storageRef).trim().split(/[\\/]/u)[0] || "";
  }

  function attachmentEnvironmentId(attachment) {
    return textOf(attachment.environment).trim() || selectedEnvironmentId();
  }

  function previewUrl(attachment) {
    const storageRef = textOf(attachment.storageRef).trim();
    const id = textOf(attachment.id).trim();
    const mimeType = textOf(attachment.mimeType).trim().toLowerCase();
    const sessionId = attachmentSessionId(attachment) || getDraft().scope.sessionId;
    if (!storageRef || !id || !mimeType || !sessionId) return "";
    return client.attachmentPreviewUrl({
      environmentId: attachmentEnvironmentId(attachment),
      sessionId,
      storageRef,
      id,
      mimeType,
    });
  }

  async function deletePending(attachment) {
    const storageRef = textOf(attachment.storageRef).trim();
    const id = textOf(attachment.id).trim();
    const mimeType = textOf(attachment.mimeType).trim();
    const sessionId = attachmentSessionId(attachment);
    if (!storageRef || !id || !mimeType || !sessionId) return;
    if (!canDeleteAttachment(attachment)) return;
    try {
      await client.deleteAttachment({
        environmentId: attachmentEnvironmentId(attachment),
        sessionId,
        storageRef,
        id,
        mimeType,
      });
    } catch (error) {
      onControlEvent({
        type: "control",
        name: "Attachment cleanup failed",
        tone: "failed",
        summary: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function cleanup(attachments) {
    for (const attachment of attachments) void deletePending(attachment);
  }

  function activeUploadCount() { return getDraft().uploading; }

  function assertCompatibleForSubmission() {
    if (selectedModelSupportsImageInput()) return;
    if (!getDraft().attachments.some(isComposerImageAttachment)) return;
    throw new ComposerSubmissionRefused(
      "The selected model does not support images. Choose an image-capable model or remove the images. Your draft was kept.",
    );
  }

  function render() {
    if (!isComposerVisible()) return;
    const available = isComposerAvailable();
    dom.attachmentButton.disabled = !available;
    dom.attachmentButton.title = !available
      ? "Configure a provider and model before attaching files"
      : selectedModelSupportsImageInput()
        ? "Attach a file or image"
        : "Attach a document (this model does not accept images)";
    dom.attachmentPreview.innerHTML = "";
    for (const attachment of getDraft().attachments) {
      const chip = document.createElement("span");
      chip.className = "attachment-chip";
      const name = escapeHtml(attachment.name || attachment.id || "file");
      const size = attachmentSizeLabel(attachment.size);
      chip.innerHTML = `
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M8 13h8M8 17h6"></path>
        </svg>
        <span class="attachment-chip-copy">
          <bdi dir="auto" title="${name}">${name}</bdi>
          ${size ? `<small>${size}</small>` : ""}
        </span>
        <button type="button" aria-label="Remove attachment ${name}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"></path></svg>
        </button>
      `;
      chip.querySelector("button")?.addEventListener("click", () => {
        getDraft().attachments = getDraft().attachments.filter(
          (item) => item.id !== attachment.id,
        );
        void deletePending(attachment);
        render();
      });
      dom.attachmentPreview.appendChild(chip);
    }
    onSendStateChange();
  }

  function removeUnsupportedImages() {
    if (selectedModelSupportsImageInput()) return;
    const unsupported = getDraft().attachments.filter(isComposerImageAttachment);
    if (unsupported.length === 0) return;
    const unsupportedIds = new Set(
      unsupported.map((attachment) => attachment.id),
    );
    getDraft().attachments = getDraft().attachments.filter(
      (attachment) => !unsupportedIds.has(attachment.id),
    );
    cleanup(unsupported);
    shell.showToast(
      "Images were removed because the selected model is text-only",
    );
  }

  function clear(options = {}) {
    const draft = getDraft();
    const attachments = draft.clearAttachments();
    render();
    if (options.cleanup !== false) cleanup(attachments);
  }

  async function upload(file) {
    if (!isComposerAvailable()) {
      throw new Error("Configure a provider and model before attaching files.");
    }
    const mimeType = resolveComposerAttachmentMimeType(file);
    if (!mimeType) throw new Error("This file type is not supported");
    const imageAttachment = isImageAttachmentMimeType(mimeType);
    if (imageAttachment && !selectedModelSupportsImageInput()) {
      throw new Error("Selected model does not support image input");
    }
    if (getDraft().attachments.length + getDraft().uploading >= 4) {
      throw new Error("You can attach up to 4 files to one request");
    }
    ensureSession();
    const draft = getDraft();
    const uploadEnvironmentId = draft.scope.environmentId;
    const uploadSessionId = draft.scope.sessionId;
    const uploadGeneration = draft.startUpload();
    try {
      const uploadedAttachment = await client.uploadAttachment({
        environmentId: uploadEnvironmentId,
        sessionId: uploadSessionId,
        name: file.name || (imageAttachment ? "image" : "file"),
        mimeType,
        file,
      });
      const attachment = {
        ...uploadedAttachment,
        sessionId: uploadSessionId,
        environment: uploadEnvironmentId,
      };
      if (!draft.acceptUpload(uploadGeneration, attachment)) {
        void deletePending(attachment);
        return;
      }
      render();
    } finally {
      draft.finishUpload(uploadGeneration);
      onSendStateChange();
    }
  }

  return {
    activeUploadCount,
    assertCompatibleForSubmission,
    clear,
    cleanup,
    deletePending,
    previewUrl,
    removeUnsupportedImages,
    render,
    upload,
  };
}

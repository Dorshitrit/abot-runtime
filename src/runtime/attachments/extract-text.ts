import { resolveRuntimeAttachmentMimeType } from "../../shared/attachments.js";
import { DocumentTextError } from "../../shared/document-text/errors.js";
import { extractCompleteOfficeText } from "../../shared/document-text/ooxml.js";
import { InformationBasketError } from "../information-basket/contracts.js";
import { BASKET_LIMITS } from "../information-basket/limits.js";
import { extractBasketPdfText } from "../information-basket/pdf-source-reader.js";
import { DEFAULT_MAX_ATTACHMENT_BYTES } from "./store.js";

function decodeAttachmentText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("attachment_encoding_unsupported");
  }
}

function attachmentParserError(error: unknown): Error {
  if (!(error instanceof DocumentTextError || error instanceof InformationBasketError))
    return new Error("attachment_content_invalid");
  switch (error.code) {
    case "document_text_too_large":
    case "document_archive_expansion_limit":
    case "basket_source_text_too_large":
    case "basket_pdf_output_too_large":
      return new Error("attachment_text_too_large");
    case "basket_pdf_page_limit":
      return new Error("attachment_pdf_page_limit");
    case "basket_pdf_timeout":
      return new Error("attachment_pdf_timeout");
    case "basket_pdf_process_unavailable":
    case "basket_pdf_protocol_invalid":
    case "basket_pdf_resource_limit":
      return new Error("attachment_pdf_unavailable");
    default:
      return new Error("attachment_content_invalid");
  }
}

async function readDocument(
  bytes: Uint8Array, extension: ".pdf" | ".docx" | ".xlsx" | ".pptx", signal?: AbortSignal,
): Promise<string> {
  try {
    // The bounded PDF subprocess reads bytes from stdin. No registration or indexing.
    if (extension === ".pdf") return await extractBasketPdfText(bytes, signal);
    return await extractCompleteOfficeText(bytes, extension, BASKET_LIMITS.maxTextCharacters, signal);
  } catch (error) {
    if (signal?.aborted) throw new Error("attachment_read_cancelled");
    throw attachmentParserError(error);
  }
}

function readAttachmentText(bytes: Uint8Array, mimeType: string, signal?: AbortSignal): string | Promise<string> {
  const extension = resolveRuntimeAttachmentMimeType(mimeType)?.extension;
  switch (extension) {
    case ".txt":
    case ".md":
    case ".csv":
    case ".json":
      return decodeAttachmentText(bytes);
    case ".pdf":
    case ".docx":
    case ".pptx":
    case ".xlsx":
      return readDocument(bytes, extension, signal);
    default:
      throw new Error("attachment_text_unsupported");
  }
}

/** Extract only from the current attachment bytes. Never expose parser diagnostics or a prefix. */
export async function extractAttachmentText(
  bytes: Uint8Array,
  mimeType: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new Error("attachment_read_cancelled");
  if (bytes.byteLength > DEFAULT_MAX_ATTACHMENT_BYTES) throw new Error("attachment_size_exceeded");
  const text = await readAttachmentText(bytes, mimeType, signal);
  if (signal?.aborted) throw new Error("attachment_read_cancelled");
  if (text.length > BASKET_LIMITS.maxTextCharacters) throw new Error("attachment_text_too_large");
  if (text.includes("\0")) throw new Error("attachment_binary_text");
  if (!text.trim()) throw new Error("attachment_no_extractable_text");
  return text;
}

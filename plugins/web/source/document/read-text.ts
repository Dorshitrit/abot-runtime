import { Parser } from "htmlparser2";
import { WebPluginError } from "../errors.js";
import { decodeLightDocumentText } from "../light/documents/document-charset.js";
import type { PublicHttpResponse } from "../public-http.js";

function htmlCharset(body: Uint8Array): string | undefined {
  let charset: string | undefined;
  const parser = new Parser({
    onopentag(name, attributes) {
      if (name !== "meta" || charset) return;
      const declaration =
        attributes["http-equiv"]?.toLowerCase() === "content-type"
          ? attributes.content?.match(/;\s*charset\s*=\s*["']?([\w.-]+)/iu)?.[1]
          : undefined;
      const label = (attributes.charset ?? declaration)?.trim();
      if (label && /^[\w.-]{1,64}$/u.test(label)) charset = label;
    },
  });
  parser.end(Buffer.from(body.subarray(0, 1024)).toString("latin1"));
  return charset;
}

function isSupportedDocumentType(type: string): boolean {
  if (type === "text/html" || type === "application/xhtml+xml") return true;
  if (type === "text/plain" || type === "text/markdown") return true;
  if (type === "text/xml" || type === "application/xml") return true;
  return /^application\/(?:[a-z0-9._+-]+\+)?json$/u.test(type);
}

/** Honor the transport charset before HTML metadata. BOM precedence and
 * malformed or unsupported byte sequences are handled by the shared decoder. */
export function readDocumentText(response: PublicHttpResponse) {
  const header = response.headers["content-type"];
  const value = (Array.isArray(header) ? header[0] : header) ?? "";
  const contentType = value.split(";", 1)[0]!.trim().toLowerCase();
  if (!isSupportedDocumentType(contentType))
    throw new WebPluginError(
      "web_response_unsupported",
      "The upstream response is not a supported textual content type.",
    );
  const isHtml =
    contentType === "text/html" || contentType === "application/xhtml+xml";
  const missingCharset = !/;\s*charset\s*=/iu.test(value);
  const charset =
    isHtml && missingCharset ? htmlCharset(response.body) : undefined;
  const encoded = charset
    ? {
        ...response,
        headers: {
          ...response.headers,
          "content-type": `${value}; charset=${charset}`,
        },
      }
    : response;
  return { contentType, isHtml, text: decodeLightDocumentText(encoded) };
}

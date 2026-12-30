import type JSZip from "jszip";
import {
  archiveMetadata,
  loadOfficeArchive,
  readBoundedXml,
  type LoadedOfficeArchive,
} from "./archive.js";
import {
  BoundedTextAccumulator,
  normalizeExtractedText,
} from "./text-accumulator.js";
import type { ExtractedDocument } from "./contracts.js";
import { failDocumentText } from "./errors.js";
import { assertDocumentXmlStructure } from "./xml-validation.js";

function decodeCodePoint(value: string, radix: number): string {
  const parsed = Number.parseInt(value, radix);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 0x10ffff) {
    return "\ufffd";
  }
  return String.fromCodePoint(parsed);
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => decodeCodePoint(hex, 16))
    .replace(/&#(\d+);/gu, (_, decimal: string) => decodeCodePoint(decimal, 10))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function extractTextNodes(xml: string, tag: string): string[] {
  const values: string[] = [];
  const pattern = new RegExp(
    `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`,
    "giu",
  );
  for (const match of xml.matchAll(pattern)) {
    values.push(decodeXml((match[1] ?? "").replace(/<[^>]+>/gu, "")));
  }
  return values;
}

function numericSuffix(name: string): number {
  return Number(name.match(/(\d+)\.xml$/u)?.[1] ?? Number.MAX_SAFE_INTEGER);
}

function archiveResult(
  accumulator: BoundedTextAccumulator,
  archive: LoadedOfficeArchive,
): ExtractedDocument {
  return accumulator.finish(
    Object.freeze({
      kind: "archive",
      archive: archiveMetadata(archive),
    }),
  );
}

export async function extractDocxText(
  bytes: Uint8Array,
  maxCharacters: number,
  signal?: AbortSignal,
): Promise<ExtractedDocument> {
  return readWordDocument(bytes, maxCharacters, signal, "preview");
}

async function readWordDocument(
  bytes: Uint8Array, maxCharacters: number, signal: AbortSignal | undefined, mode: OfficeReadMode,
): Promise<ExtractedDocument> {
  signal?.throwIfAborted();
  const archive = await loadOfficeArchive(bytes);
  signal?.throwIfAborted();
  if (mode === "complete" && !archive.zip.file("word/document.xml"))
    failDocumentText("document_archive_invalid", "The Word document body is missing.");
  const names = Object.keys(archive.zip.files)
    .filter((name) =>
      /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml$/u.test(
        name,
      ),
    )
    .sort((left, right) =>
      left === "word/document.xml"
        ? -1
        : right === "word/document.xml"
          ? 1
          : left.localeCompare(right),
    );
  const accumulator = new BoundedTextAccumulator(maxCharacters);
  for (const name of names) {
    const entry = archive.zip.file(name);
    if (!entry) continue;
    const xml = await readBoundedXml(entry, archive.budget, signal);
    assertDocumentXmlStructure(xml);
    const normalized = xml
      .replace(/<w:tab\b[^>]*\/>/giu, "\t")
      .replace(/<w:br\b[^>]*\/>/giu, "\n")
      .replace(/<\/w:tc>/giu, "\t")
      .replace(/<\/w:p>/giu, "\n");
    const text = normalizeExtractedText(
      decodeXml(
        normalized
          .replace(/<(?!\/?w:t\b)[^>]+>/giu, "")
          .replace(/<\/?w:t\b[^>]*>/giu, ""),
      )
        .replace(/[ \t]+\n/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n"),
    );
    accumulator.append(text);
  }
  return archiveResult(accumulator, archive);
}

/** Whole-document consumers cannot use a preview, partial XML or generated labels alone. */
export async function extractCompleteOfficeText(
  bytes: Uint8Array,
  extension: ".docx" | ".pptx" | ".xlsx",
  maxCharacters: number,
  signal?: AbortSignal,
): Promise<string> {
  const read = { ".docx": readWordDocument, ".pptx": readPresentation, ".xlsx": readWorkbook }[extension];
  const result = await read(bytes, maxCharacters, signal, "complete");
  if (result.textBounds.truncated) failDocumentText("document_text_too_large", "Document text exceeds the limit.");
  return result.text;
}

type OfficeReadMode = "preview" | "complete";

async function readOfficePart(
  entry: JSZip.JSZipObject,
  archive: LoadedOfficeArchive,
  signal: AbortSignal | undefined,
  mode: OfficeReadMode,
) {
  const xml = await readBoundedXml(entry, archive.budget, signal);
  if (mode === "complete") assertDocumentXmlStructure(xml);
  return xml;
}

function appendOfficeSection(
  accumulator: BoundedTextAccumulator, mode: OfficeReadMode, label: string, content: string,
) {
  if (content) return accumulator.append(label + "\n" + content);
  if (mode === "preview") accumulator.append(label);
}

export async function extractPptxText(
  bytes: Uint8Array,
  maxCharacters: number,
  signal?: AbortSignal,
): Promise<ExtractedDocument> {
  return readPresentation(bytes, maxCharacters, signal, "preview");
}

async function readPresentation(
  bytes: Uint8Array, maxCharacters: number, signal: AbortSignal | undefined, mode: OfficeReadMode,
): Promise<ExtractedDocument> {
  signal?.throwIfAborted();
  const archive = await loadOfficeArchive(bytes);
  signal?.throwIfAborted();
  const names = Object.keys(archive.zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
    .sort((left, right) => numericSuffix(left) - numericSuffix(right));
  const accumulator = new BoundedTextAccumulator(maxCharacters);
  for (const [index, name] of names.entries()) {
    const entry = archive.zip.file(name);
    if (!entry) continue;
    const xml = await readOfficePart(entry, archive, signal, mode);
    const content = normalizeExtractedText(
      extractTextNodes(xml, "a:t").filter(Boolean).join("\n"),
    );
    appendOfficeSection(accumulator, mode, `[Slide ${index + 1}]`, content);
  }
  return archiveResult(accumulator, archive);
}

function sharedCellText(raw: string, sharedStrings: readonly string[], mode: OfficeReadMode): string {
  if (mode === "complete" && !/^\d+$/u.test(raw.trim()))
    failDocumentText("document_xml_invalid", "The shared cell reference is invalid.");
  const index = Number(raw);
  if (Number.isSafeInteger(index) && index >= 0 && index < sharedStrings.length) return sharedStrings[index]!;
  if (mode === "complete") failDocumentText("document_xml_invalid", "The shared cell text is missing.");
  return raw;
}

function cellValue(
  attributes: string,
  body: string,
  sharedStrings: readonly string[],
  mode: OfficeReadMode,
): string {
  const type = attributes.match(/\bt="([^"]+)"/u)?.[1];
  const rawValue = body.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/iu)?.[1];
  if (type === "s" && rawValue !== undefined) return sharedCellText(rawValue, sharedStrings, mode);
  if (type === "inlineStr") return extractTextNodes(body, "t").join("");
  return decodeXml(rawValue ?? "");
}

export async function extractXlsxText(
  bytes: Uint8Array,
  maxCharacters: number,
  signal?: AbortSignal,
): Promise<ExtractedDocument> {
  return readWorkbook(bytes, maxCharacters, signal, "preview");
}

async function readWorkbook(
  bytes: Uint8Array, maxCharacters: number, signal: AbortSignal | undefined, mode: OfficeReadMode,
): Promise<ExtractedDocument> {
  signal?.throwIfAborted();
  const archive = await loadOfficeArchive(bytes);
  signal?.throwIfAborted();
  const sharedStrings: string[] = [];
  const sharedEntry = archive.zip.file("xl/sharedStrings.xml");
  if (sharedEntry) {
    const sharedXml = await readOfficePart(sharedEntry, archive, signal, mode);
    for (const match of sharedXml.matchAll(
      /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/giu,
    )) {
      sharedStrings.push(extractTextNodes(match[1] ?? "", "t").join(""));
    }
  }

  const sheetNames = Object.keys(archive.zip.files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(name))
    .sort((left, right) => numericSuffix(left) - numericSuffix(right));
  const accumulator = new BoundedTextAccumulator(maxCharacters);
  // A tiny reference can expand to a long shared string. Charge before joining rows.
  let remainingCellCharacters = mode === "complete" ? maxCharacters : Infinity;
  // A self-closing blank cell must not absorb the next cell's type or value.
  const cellsInRow = mode === "complete"
    ? /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/giu
    : /<c([^>]*)>([\s\S]*?)<\/c>/giu;
  for (const [index, name] of sheetNames.entries()) {
    const entry = archive.zip.file(name);
    if (!entry) continue;
    const xml = await readOfficePart(entry, archive, signal, mode);
    const rows: string[] = [];
    for (const rowMatch of xml.matchAll(
      /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/giu,
    )) {
      const cells: string[] = [];
      for (const cellMatch of (rowMatch[1] ?? "").matchAll(cellsInRow)) {
        const cell = cellValue(cellMatch[1] ?? "", cellMatch[2] ?? "", sharedStrings, mode);
        remainingCellCharacters -= cell.length;
        if (remainingCellCharacters < 0)
          failDocumentText("document_text_too_large", "Expanded spreadsheet text exceeds the limit.");
        cells.push(cell);
      }
      rows.push(cells.join("\t"));
    }
    const content = normalizeExtractedText(rows.join("\n"));
    appendOfficeSection(accumulator, mode, `[Sheet ${index + 1}]`, content);
  }
  return archiveResult(accumulator, archive);
}

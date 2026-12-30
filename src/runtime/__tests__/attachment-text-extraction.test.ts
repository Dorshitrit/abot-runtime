import JSZip from "jszip";
import { expect, test } from "vitest";
import { extractPptxText, extractXlsxText } from "../../plugin-sdk/document-text.js";
import { extractAttachmentText } from "../attachments/extract-text.js";
import { DEFAULT_MAX_ATTACHMENT_BYTES } from "../attachments/store.js";
import { informationBasketDocument } from "./support/information-basket-document-fixture.js";

const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const pptx = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const pdf = "application/pdf";

async function officeBytes(parts: Record<string, string>) {
  const zip = new JSZip();
  for (const [name, xml] of Object.entries(parts)) zip.file(name, xml);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

test.each(["text/plain", "text/markdown", "text/csv", "APPLICATION/JSON; charset=utf-8"])(
  "preserves UTF-8 text and whitespace in %s", async mimeType => {
    const text = '  {"דו״ח":"שורה אחת"}\r\n';
    const bytes = Buffer.from("\uFEFF" + text);
    expect(await extractAttachmentText(bytes, mimeType)).toBe(text);
  },
);

test.each([
  [Buffer.from(" \n\t"), "text/plain", "attachment_no_extractable_text"],
  [Buffer.from("body\0tail"), "text/csv", "attachment_binary_text"],
  [Buffer.from([0xc0, 0x80]), "text/markdown", "attachment_encoding_unsupported"],
  [Buffer.from("rich text"), "application/rtf", "attachment_text_unsupported"],
  [Buffer.from("body"), "image/jpeg", "attachment_text_unsupported"],
  [Buffer.from("broken archive"), docx, "attachment_content_invalid"],
  [Buffer.from("private parser content"), pdf, "attachment_content_invalid"],
] as const)("rejects unsupported or unreadable input #%#", async (bytes, mimeType, code) => {
  await expect(extractAttachmentText(bytes, mimeType)).rejects.toMatchObject({ message: code });
});

test("applies byte and UTF-16 ceilings separately and never returns a prefix", async () => {
  const text = "🚀".repeat(375_000);
  expect(await extractAttachmentText(Buffer.from(text), "text/plain")).toBe(text);
  await expect(extractAttachmentText(Buffer.from(text + "!"), "text/plain"))
    .rejects.toThrow("attachment_text_too_large");
  await expect(extractAttachmentText(Buffer.alloc(DEFAULT_MAX_ATTACHMENT_BYTES + 1), pdf))
    .rejects.toThrow("attachment_size_exceeded");
  const oversized = await officeBytes({
    "word/document.xml": "<w:document><w:t>" + "a".repeat(750_001) + "</w:t></w:document>",
  });
  await expect(extractAttachmentText(oversized, docx)).rejects.toThrow("attachment_text_too_large");
});

test("extracts real PDF and DOCX fixtures directly from bytes", async () => {
  const document = await informationBasketDocument("docx");
  expect(await extractAttachmentText(document.bytes, docx)).toContain(document.expected);
  const source = await informationBasketDocument("pdf");
  expect(await extractAttachmentText(source.bytes, pdf)).toContain(source.expected);
  const blank = Buffer.from(source.bytes);
  const start = blank.indexOf(source.expected);
  expect(start).toBeGreaterThan(0);
  blank.fill(" ", start, start + source.expected.length);
  await expect(extractAttachmentText(blank, pdf)).rejects.toThrow("attachment_no_extractable_text");
}, 15_000);

test("reads ordered slide text and resolves inline and shared spreadsheet values", async () => {
  const slides = await officeBytes({
    "ppt/slides/slide2.xml": "<p:sld><a:t>Later</a:t></p:sld>",
    "ppt/slides/slide1.xml": "<p:sld><a:t>Before &amp; after</a:t></p:sld>",
  });
  expect(await extractAttachmentText(slides, pptx)).toBe("[Slide 1]\nBefore & after\n\n[Slide 2]\nLater");
  const workbook = await officeBytes({
    "xl/sharedStrings.xml": "<sst><si><t>Label</t></si></sst>",
    "xl/worksheets/sheet1.xml": '<worksheet><row><c t="s"><v>0</v></c><c><v>123</v></c>' +
      '<c r="C1"/><c t="s"><v>0</v></c></row>' +
      '<row><c t="inlineStr"><is><t>שורה</t></is></c></row></worksheet>',
  });
  expect(await extractAttachmentText(workbook, xlsx)).toBe("[Sheet 1]\nLabel\t123\t\tLabel\nשורה");
});

test("rejects generated labels without source text and preserves SDK preview behavior", async () => {
  const slides = await officeBytes({ "ppt/slides/slide1.xml": "<p:sld/>" });
  const workbook = await officeBytes({ "xl/worksheets/sheet1.xml": "<worksheet/>" });
  await expect(extractAttachmentText(slides, pptx)).rejects.toThrow("attachment_no_extractable_text");
  await expect(extractAttachmentText(workbook, xlsx)).rejects.toThrow("attachment_no_extractable_text");
  expect((await extractPptxText(slides, 100)).text).toBe("[Slide 1]");
  expect((await extractXlsxText(workbook, 100)).text).toBe("[Sheet 1]");
});

test.each([
  [docx, "word/document.xml", "<w:document><w:t>prefix</w:t>"],
  [pptx, "ppt/slides/slide1.xml", "<p:sld><a:t>prefix</a:t>"],
  [xlsx, "xl/worksheets/sheet1.xml", "<worksheet><row><c><v>42</v></c></row>"],
])("rejects a surviving prefix in malformed Office XML for %s", async (mimeType, name, xml) => {
  await expect(extractAttachmentText(await officeBytes({ [name]: xml }), mimeType))
    .rejects.toThrow("attachment_content_invalid");
});

test("rejects Word headers without a body and unresolved spreadsheet references", async () => {
  const headers = await officeBytes({ "word/header1.xml": "<w:hdr><w:t>header</w:t></w:hdr>" });
  const workbook = await officeBytes({
    "xl/worksheets/sheet1.xml": '<worksheet><row><c t="s"><v>42</v></c></row></worksheet>',
  });
  await expect(extractAttachmentText(headers, docx)).rejects.toThrow("attachment_content_invalid");
  await expect(extractAttachmentText(workbook, xlsx)).rejects.toThrow("attachment_content_invalid");
  expect((await extractXlsxText(workbook, 100)).text).toBe("[Sheet 1]\n42");
});

test("charges expanded shared strings and preserves the SDK truncation report", async () => {
  const workbook = await officeBytes({
    "xl/sharedStrings.xml": "<sst><si><t>" + "x".repeat(30_000) + "</t></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><row>" + '<c t="s"><v>0</v></c>'.repeat(26) + "</row></worksheet>",
  });
  await expect(extractAttachmentText(workbook, xlsx)).rejects.toThrow("attachment_text_too_large");
  expect((await extractXlsxText(workbook, 20)).textBounds)
    .toMatchObject({ truncated: true, returnedCharacters: 20, totalCharacters: 780_035 });
});

test("pre-cancelled and in-flight PDF reads never expose cancellation details", async () => {
  const { bytes } = await informationBasketDocument("pdf");
  const controller = new AbortController();
  const active = extractAttachmentText(bytes, pdf, controller.signal);
  controller.abort(new Error("private detail"));
  await expect(active).rejects.toMatchObject({ message: "attachment_read_cancelled" });
  await expect(extractAttachmentText(bytes, pdf, controller.signal))
    .rejects.toMatchObject({ message: "attachment_read_cancelled" });
});

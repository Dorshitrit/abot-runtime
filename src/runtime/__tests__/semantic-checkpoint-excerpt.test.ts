import { expect, test } from "vitest";
import { excerptCheckpointEvidence } from "../context/semantic-compaction/checkpoint-excerpt.js";

test.each([
  "目前版本已通過驗證，請保留來源資料並確認報告的日期。",
  "การทดสอบภาษาไทยสำเร็จแล้วควรตรวจสอบหลักฐานต่อไป",
])("dense prose is shortened on a complete Unicode word boundary", sentence => {
  const text = sentence.repeat(6);
  const excerpt = excerptCheckpointEvidence(text, 56);
  expect(excerpt).toMatch(/ \[…\]$/u);
  const quotation = excerpt.slice(0, -4);
  expect(quotation.length).toBeLessThan(text.length);
  expect(text.startsWith(quotation)).toBe(true);
  const segments = new Intl.Segmenter("und", { granularity: "word" }).segment(text);
  expect(Array.from(segments).some(segment => segment.isWordLike &&
    segment.index + segment.segment.length === quotation.length)).toBe(true);
  expect(excerptCheckpointEvidence(excerpt, 32).match(/\[…\]/gu)).toHaveLength(1);
});

test.each([
  "https://example.com/download/資料來源/詳細內容/完整下載地址?format=json",
  "資料來源存放位置_讀取完整索引_保持字串完整_002",
  "e890c7b6b7dc4b6a90dd6dcec11b55d490f01595",
])("an atomic identifier is retained when it cannot yield smaller complete evidence", text => {
  expect(excerptCheckpointEvidence(text, 0)).toBe(text);
});

import type { SemanticCompactionCandidate, SemanticCompactionDigest } from "./contracts.js";

const OMISSION = " […]";
const MINIMUM_EXCERPT_CHARACTERS = 24;
const MAX_CAP_PROBES = 6;
let wordSegmenter: Intl.Segmenter | undefined;

function* evidenceWordEnds(content: string) {
  for (const token of content.matchAll(/\S+/gu)) {
    const word = token[0];
    // Dense natural language can contain many Unicode words with no whitespace. Keep atomic
    // paths, URLs and machine identifiers intact, even when they contain non-ASCII characters.
    if (word.length > MINIMUM_EXCERPT_CHARACTERS && /[^\x00-\x7f]/u.test(word) && !/[:/@#?=_\\-]/u.test(word)) {
      wordSegmenter ??= new Intl.Segmenter("und", { granularity: "word" });
      for (const part of wordSegmenter.segment(word)) {
        if (part.isWordLike) yield token.index + part.index + part.segment.length;
      }
    } else if (/[\p{L}\p{N}]/u.test(word)) {
      yield token.index + word.length;
    }
  }
}

/** Keep a contiguous, visibly partial quotation. Never reduce a source account to a marker. */
export function excerptCheckpointEvidence(text: string, maximumCharacters: number): string {
  if (text.length <= maximumCharacters) return text;
  const content = text.endsWith(OMISSION) ? text.slice(0, -OMISSION.length) : text;
  let evidenceWords = 0;
  let minimumEnd = 0;
  let end = 0;
  const limit = Math.max(0, maximumCharacters - OMISSION.length);
  for (const tokenEnd of evidenceWordEnds(content)) {
    evidenceWords++;
    if (!minimumEnd && evidenceWords >= 2 && tokenEnd >= MINIMUM_EXCERPT_CHARACTERS) minimumEnd = tokenEnd;
    if (tokenEnd <= limit) end = tokenEnd;
    else if (minimumEnd) break;
  }
  if (!minimumEnd) return text;
  const excerpt = content.slice(0, Math.max(minimumEnd, end)) + OMISSION;
  return excerpt.length < text.length ? excerpt : text;
}

/** Search for a fitting common excerpt length, leaving short accounts and all binding metadata intact. */
export async function fitCheckpointEvidenceExcerpts(
  candidate: SemanticCompactionCandidate,
  projectDigest: (row: SemanticCompactionDigest, index: number, maximumCharacters: number) => string,
  admits: (candidate: SemanticCompactionCandidate) => Promise<boolean>,
): Promise<SemanticCompactionCandidate | undefined> {
  const project = (maximumCharacters: number) => {
    const sourceDigests = candidate.sourceDigests.map((row, index) => {
      const digest = projectDigest(row, index, maximumCharacters);
      return digest === row.digest ? row : Object.freeze({ ...row, digest });
    });
    return Object.freeze({ ...candidate, sourceDigests: Object.freeze(sourceDigests) });
  };
  const minimum = project(0);
  if (minimum.sourceDigests.every((row, index) => row === candidate.sourceDigests[index])) return undefined;
  let high = candidate.sourceDigests.reduce((max, row, index) => minimum.sourceDigests[index] === row
    ? max : Math.max(max, row.digest.length), 0);
  let rejected = project(high);
  if (rejected.sourceDigests.some((row, index) => row !== candidate.sourceDigests[index]) && await admits(rejected))
    return rejected;
  let fitting = await admits(minimum) ? minimum : undefined;
  let low = 0;
  // Tokenization can differ across consumers. Only a candidate with its own complete proof can be returned.
  for (let probe = 0; probe < MAX_CAP_PROBES && high - low > 1; probe++) {
    const cap = Math.floor((low + high) / 2);
    const proposed = project(cap);
    const same = (other: SemanticCompactionCandidate) =>
      proposed.sourceDigests.every((row, index) => row.digest === other.sourceDigests[index]!.digest);
    if (fitting && same(fitting)) low = cap;
    else if (same(rejected) || (!fitting && same(minimum))) high = cap;
    else if (await admits(proposed)) {
      fitting = proposed;
      low = cap;
    } else {
      rejected = proposed;
      high = cap;
    }
  }
  return fitting;
}

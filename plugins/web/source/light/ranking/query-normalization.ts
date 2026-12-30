import { catalogTerms } from "../sources/catalog-vocabulary.js";

const QUERY_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "was",
  "what",
  "when",
  "where",
  "which",
  "who",
  "with",
  "או",
  "איך",
  "אילו",
  "איזה",
  "את",
  "האם",
  "הוא",
  "היא",
  "הם",
  "זה",
  "זו",
  "מה",
  "מי",
  "מתי",
  "של",
  "על",
  "עם",
]);

export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u0591-\u05BD\u05BF-\u05C2\u05C4-\u05C5\u05C7]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function queryTerms(query: string): readonly string[] {
  const terms = textTerms(query);
  const significant = terms.filter((term) => !QUERY_STOP_WORDS.has(term));
  return Object.freeze([...new Set(significant.length ? significant : terms)]);
}

export function textTerms(text: string): readonly string[] {
  return catalogTerms(normalizeSearchText(text).split(/\s+/u).filter(Boolean));
}

export function preferredLanguage(
  query: string,
  language?: string,
): string | undefined {
  if (language) return language.toLowerCase().split("-")[0];
  if (/\p{Script=Hebrew}/u.test(query)) return "he";
  if (/\p{Script=Latin}/u.test(query)) return "en";
  return undefined;
}

export function countTermMatches(query: string, text: string): number {
  const available = new Set(textTerms(text));
  return queryTerms(query).filter((term) => available.has(term)).length;
}

// Bilingual labels for catalog topics. Match the same concept in the source
// description, a discovered link and the fetched article. This is not a
// translation service, and unknown words retain their original spelling.
const TOPICS: readonly (readonly string[])[] = [
  ["government", "ממשלה", "ממשלת"],
  ["israel", "ישראל"],
  ["britain", "בריטניה"],
  ["politics", "פוליטיקה"],
  ["wikipedia", "ויקיפדיה"],
  ["history", "היסטוריה"],
  ["science", "מדע"],
  ["research", "מחקר", "מחקרים"],
  ["space", "חלל"],
  ["astronomy", "אסטרונומיה"],
  ["biology", "ביולוגיה"],
  ["physics", "פיזיקה"],
  ["news", "חדשות"],
  ["world", "עולם"],
  ["international", "בינלאומי", "בינלאומית"],
  ["technology", "טכנולוגיה"],
  ["software", "תוכנה"],
  ["model", "models", "מודל", "מודלים"],
  ["version", "versions", "גרסה", "גרסאות"],
  ["ai", "artificial intelligence", "בינה מלאכותית"],
  ["prime minister", "ראש ממשלה", "ראש הממשלה"],
];

const single = new Map<string, string>();
const pairs = new Map<string, Map<string, string>>();
for (const group of TOPICS) {
  const key = group[0]!;
  for (const label of group) {
    const [first, second] = label.split(" ");
    if (!second) {
      single.set(first!, key);
      continue;
    }
    const endings = pairs.get(first!) ?? new Map<string, string>();
    endings.set(second, key);
    pairs.set(first!, endings);
  }
}

function catalogTerm(word: string): string {
  const exact = single.get(word);
  if (exact) return exact;
  // Only remove attached Hebrew prepositions/articles on a known topic.
  const unprefixed = word.replace(/^[ובכלמה](?=\p{Script=Hebrew}{3,}$)/u, "");
  return single.get(unprefixed) ?? word;
}

export function catalogTerms(words: readonly string[]): string[] {
  const terms: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const pair = pairs.get(word)?.get(words[index + 1] ?? "");
    if (pair) {
      terms.push(pair);
      index += 1;
      continue;
    }
    terms.push(catalogTerm(word));
  }
  return terms;
}

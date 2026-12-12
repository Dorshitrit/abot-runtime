import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import { TOOL_QUERY_MAX_LENGTH, TOOL_SEARCH_RESULT_LIMIT } from "../role-calls/capability-discovery.js";
import type { CapabilityDescriptor } from "./index.js";

export { TOOL_QUERY_MAX_LENGTH, TOOL_SEARCH_RESULT_LIMIT };
export const toolSearchProperties = {
  query: { type: "string", minLength: 1, maxLength: TOOL_QUERY_MAX_LENGTH,
    description: "Tool name or keywords describing the operation." },
};

function terms(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

type SearchEntry = {
  tool: CapabilityDescriptor;
  metadata?: ToolAvailabilityEntry;
  action: string;
  score: number;
};

const connectingWords = new Set("a an the and or to in on with at by of within for from".split(" "));

function regularPlural(word: string): string {
  if (/[^aeiou]y$/.test(word)) return word.slice(0, -1) + "ies";
  return word + (/(?:s|sh|ch|x|z)$/.test(word) ? "es" : "s");
}

type SearchTerm = readonly string[];

/** Match a word and its regular English inflections against literal catalog words. */
function wordForms(word: string): SearchTerm {
  if (!/^[a-z]+$/.test(word)) return [word];
  const forms = [word, regularPlural(word)];
  if (!word.endsWith("s")) return forms;
  const singulars = [word.slice(0, -1)];
  if (word.endsWith("es")) singulars.push(word.slice(0, -2));
  if (word.endsWith("ies")) singulars.push(word.slice(0, -3) + "y");
  return [...forms, ...singulars.filter(base => base && !connectingWords.has(base) && regularPlural(base) === word)];
}

// Rank the object of an action separately, so a common verb cannot crowd out another action.
function subjectScore({ tool, metadata }: SearchEntry, subject: ReadonlySet<SearchTerm>): number {
  const fields = [
    [tool.capabilityId, 4], [metadata?.toolName, 3], [metadata?.pluginName, 2],
    [tool.summary.split(/(?<=[.!?])\s/, 1)[0], 2], [metadata?.pluginDescription, 1],
    [tool.summary, 0.5],
  ] as const;
  const weights = new Map<SearchTerm, number>();
  for (const [text, weight] of fields) {
    const words = new Set(terms(text ?? ""));
    for (const term of subject) {
      if (term.some(form => words.has(form))) weights.set(term, Math.max(weights.get(term) ?? 0, weight));
    }
  }
  return [...weights.values()].reduce((sum, weight) => sum + weight, 0);
}

function selectActionMatches(entries: readonly SearchEntry[], query: readonly SearchTerm[]): CapabilityDescriptor[] {
  const candidates = new Map<string, SearchEntry[]>();
  for (const entry of entries) {
    const group = candidates.get(entry.action) ?? [];
    group.push(entry);
    candidates.set(entry.action, group);
  }
  // Read and write are operation families in registries with more specific operation names.
  for (const action of ["read", "write"]) {
    if (candidates.has(action)) continue;
    const family = entries.filter(({ tool }) => tool.catalogGroups?.includes(action));
    if (family.length) candidates.set(action, family);
  }

  const subjects = new Map<string, Set<SearchTerm>>();
  const shared = new Set<SearchTerm>();
  let current: Set<SearchTerm> | undefined;
  for (const term of query) {
    const action = term.find(form => candidates.has(form));
    if (action) {
      current = subjects.get(action) ?? new Set<SearchTerm>();
      subjects.set(action, current);
      continue;
    }
    shared.add(term);
    current?.add(term);
  }
  if (subjects.size < 2) return [];
  const matches: CapabilityDescriptor[] = [];
  for (const [action, words] of subjects) {
    const subject = words.size ? words : shared;
    const ranked = candidates.get(action)!.map(entry => ({ entry, score: subjectScore(entry, subject) }));
    ranked.sort((a, b) => b.score - a.score || b.entry.score - a.entry.score);
    matches.push(ranked[0]!.entry.tool);
  }
  return matches;
}

/** Search within the caller's eligible descriptors. Metadata never adds candidates. */
export function findToolMatches(
  catalog: readonly CapabilityDescriptor[], query: string, metadata: readonly ToolAvailabilityEntry[] = [],
): readonly CapabilityDescriptor[] {
  const normalized = query.trim().toLowerCase();
  const exact = catalog.find(tool => tool.capabilityId.toLowerCase() === normalized);
  if (exact) return [exact];
  const words = terms(normalized).filter(word => !connectingWords.has(word));
  if (!words.length) return [];
  const keywords = new Map([...new Set(words)].map(word => [word, wordForms(word)]));
  const entries = new Map(metadata.map(entry => [entry.operationId, entry]));
  const ranked = catalog.map(tool => {
    const entry = entries.get(tool.capabilityId);
    const names = new Set(terms([tool.capabilityId, entry?.toolName, entry?.pluginName].join(" ")));
    const description = new Set(terms([tool.summary, entry?.summary, entry?.pluginDescription].join(" ")));
    let score = 0;
    for (const term of keywords.values()) {
      if (term.some(form => names.has(form))) score += 4;
      if (term.some(form => description.has(form))) score += 1;
    }
    return { tool, metadata: entry, action: terms(tool.capabilityId)[0] ?? "", score };
  });
  const lexical = ranked.filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).map(hit => hit.tool);
  if (!lexical.length) return [];
  const byAction = selectActionMatches(ranked, words.map(word => keywords.get(word)!));
  const matches = new Set([lexical[0]!, ...byAction, ...lexical]);
  // A stable sort preserves the relevance and action ordering within each priority.
  const priority = (tool: CapabilityDescriptor) => entries.get(tool.capabilityId)?.priority ?? 0;
  return [...matches].sort((left, right) => priority(right) - priority(left)).slice(0, TOOL_SEARCH_RESULT_LIMIT);
}

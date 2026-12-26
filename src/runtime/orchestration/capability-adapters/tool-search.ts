import type { DiscoveryTool } from "../../capabilities/tool-availability.js";
import { CoreCatalogGroup } from "../../../capabilities/tool-catalog-groups.js";
import { TOOL_QUERY_MAX_LENGTH, TOOL_SEARCH_RESULT_LIMIT } from "../role-calls/capability-discovery.js";
import type { CapabilityDescriptor } from "./index.js";

export { TOOL_QUERY_MAX_LENGTH, TOOL_SEARCH_RESULT_LIMIT };
export function toolSearchProperties(targetDescription?: string) {
  return {
    query: { type: "string", minLength: 1, maxLength: TOOL_QUERY_MAX_LENGTH,
      description: "Tool name or short English keywords for the action and source. Save the actual search terms for the tool." },
    ...(targetDescription ? { target: { description: targetDescription,
      anyOf: [{ type: "string", minLength: 1, maxLength: TOOL_QUERY_MAX_LENGTH }, { type: "null" }] } } : {}),
  };
}

function terms(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

type SearchEntry = {
  tool: CapabilityDescriptor;
  metadata?: DiscoveryTool;
  action: string;
  score: number;
  matchesSubject: boolean;
  namesSubject: boolean;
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

function toolNames(tool: CapabilityDescriptor, entry?: DiscoveryTool): string[] {
  return terms([tool.capabilityId, entry?.toolName, entry?.pluginName].join(" "));
}

export function hasNamedMatch(query: string, matches: readonly CapabilityDescriptor[], metadata: readonly DiscoveryTool[]): boolean {
  const entries = new Map(metadata.map(entry => [entry.operationId, entry]));
  const names = new Set(matches.flatMap(tool => {
    const entry = entries.get(tool.capabilityId);
    return [...toolNames(tool, entry), ...terms(entry?.operationSearchTerms ?? "")];
  }));
  return terms(query).some(word => !connectingWords.has(word) && wordForms(word).some(form => names.has(form)));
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
  for (const action of [CoreCatalogGroup.READ, CoreCatalogGroup.WRITE]) {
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
  catalog: readonly CapabilityDescriptor[], query: string, metadata: readonly DiscoveryTool[] = [],
): readonly CapabilityDescriptor[] {
  return rankToolMatches(catalog, query, metadata).slice(0, TOOL_SEARCH_RESULT_LIMIT);
}

/** Full ranking for discovery hints. Only findToolMatches selects an executable offer. */
export function rankToolMatches(
  catalog: readonly CapabilityDescriptor[], query: string, metadata: readonly DiscoveryTool[] = [],
): readonly CapabilityDescriptor[] {
  const normalized = query.trim().toLowerCase();
  const exact = catalog.find(tool => tool.capabilityId.toLowerCase() === normalized);
  if (exact) return [exact];
  const words = terms(normalized).filter(word => !connectingWords.has(word));
  if (!words.length) return [];
  const keywords = new Map([...new Set(words)].map(word => [word, wordForms(word)]));
  const entries = new Map(metadata.map(entry => [entry.operationId, entry]));
  const actions = new Set(catalog.map(tool => terms(tool.capabilityId)[0]));
  const requestedActions = new Set([...keywords.values()].flatMap(forms => forms.filter(form => actions.has(form))));
  const ranked = catalog.map(tool => {
    const entry = entries.get(tool.capabilityId);
    const names = new Set(toolNames(tool, entry));
    const aliases = new Set(terms(entry?.operationSearchTerms ?? ""));
    const description = new Set(terms([tool.summary, entry?.summary, entry?.pluginDescription].join(" ")));
    let score = 0;
    let matchesSubject = false;
    let namesSubject = false;
    for (const term of keywords.values()) {
      const named = term.some(form => names.has(form));
      const alias = term.some(form => aliases.has(form));
      const described = term.some(form => description.has(form));
      if (!named && !alias && !described) continue;
      if (!term.some(form => requestedActions.has(form))) {
        matchesSubject = true;
        if (named) namesSubject = true;
      }
      // Aliases improve ranking without narrowing the search to a named source.
      if (named || alias) score += 4;
      if (described) score += 1;
    }
    return { tool, metadata: entry, action: terms(tool.capabilityId)[0] ?? "", score, matchesSubject, namesSubject };
  });
  // A shared verb alone is a poor match when we also found the requested subject.
  // Keep multi-action coverage and fall back to the verb for unfamiliar subjects.
  const byAction = selectActionMatches(ranked, words.map(word => keywords.get(word)!));
  const relevant = ranked.filter(hit => hit.score > 0);
  const specific = !byAction.length && requestedActions.size === 1 ? relevant.filter(hit => hit.matchesSubject) : [];
  const named = specific.filter(hit => hit.namesSubject);
  const focused = named.some(hit => requestedActions.has(hit.action)) ? named : specific;
  const lexical = (focused.length ? focused : relevant)
    .sort((a, b) => b.score - a.score).map(hit => hit.tool);
  if (!lexical.length) return [];
  const matches = new Set([lexical[0]!, ...byAction, ...lexical]);
  // A stable sort preserves the relevance and action ordering within each priority.
  const priority = (tool: CapabilityDescriptor) => entries.get(tool.capabilityId)?.priority ?? 0;
  return [...matches].sort((left, right) => priority(right) - priority(left));
}

import type { LightSearchMetadata } from "../light/search-metadata.js";
import { WEB_LIMITS } from "../limits.js";
import { fairSearchHits } from "../research.js";
import { renderSearchSource } from "../search-source-presentation.js";
import type {
  QueryResult,
  SearchHit,
  SearchOptions,
  SourceFetch,
} from "../search-types.js";

type SourceInput = Readonly<{
  hit: SearchHit;
  queryIds: readonly string[];
  page?: SourceFetch;
  retrieval?: SourceFetch;
}>;
type Block = ReturnType<typeof renderSearchSource>;
type Allocation = { input: SourceInput; block: Block; reference?: string };
type EvidenceSize = Readonly<{ snippetChars: number; contentChars: number }>;

// First admit small excerpts in round-robin order. Grow them in rounds so the
// first pages cannot spend later queries' space. Always keep full URLs.
const INITIAL: EvidenceSize = { snippetChars: 96, contentChars: 192 };
const EXPANSIONS: readonly EvidenceSize[] = [
  { snippetChars: 160, contentChars: 400 },
  { snippetChars: 280, contentChars: 900 },
  { snippetChars: 480, contentChars: 1_600 },
  {
    snippetChars: WEB_LIMITS.upstreamSnippetChars,
    contentChars: WEB_LIMITS.sourceOutputChars,
  },
];

type SourceSelection = Readonly<{
  results: readonly QueryResult[];
  sourceFetches: readonly SourceFetch[];
  sourceRetrievals?: readonly SourceFetch[];
  options?: SearchOptions;
}>;

function rankedSources(params: SourceSelection): SourceInput[] {
  const pages = new Map(
    params.sourceFetches.map((entry) => [entry.hit.url, entry]),
  );
  const retrieved = new Map(
    params.sourceRetrievals?.map((entry) => [entry.hit.url, entry]),
  );
  return fairSearchHits(params.results).map((hit) => {
    const queryIds: string[] = [];
    let snippet = hit.snippet;
    for (const [index, result] of params.results.entries()) {
      const match = result.hits.find((item) => item.url === hit.url);
      if (!match) continue;
      queryIds.push(`Q${index + 1}`);
      if (!snippet.trim()) snippet = match.snippet;
    }
    const page = pages.get(hit.url);
    return {
      hit: { ...hit, snippet },
      queryIds,
      page: params.options?.discoveryOnly ? undefined : page,
      retrieval: retrieved.get(hit.url) ?? page,
    };
  });
}

export function allocateSearchSources(
  params: SourceSelection & { lightSearch?: LightSearchMetadata },
  available: number,
) {
  const reference = params.options?.reference;
  const reservedId = reference ? "x".repeat(64) : undefined;
  const render = (entry: SourceInput, size: EvidenceSize, id?: string) =>
    renderSearchSource(
      entry.hit,
      entry.page,
      params.lightSearch,
      entry.retrieval,
      {
        queryIds: entry.queryIds,
        reference: id,
        ...size,
      },
    );
  const visible: Allocation[] = [];
  const omitted: Block[] = [];
  let remaining = available;
  for (const entry of rankedSources(params)) {
    const preview = render(entry, INITIAL, reservedId);
    if (preview.text.length + 1 > remaining) {
      omitted.push(preview);
      continue;
    }
    const id = reference?.(entry.hit.url);
    const block = reference ? render(entry, INITIAL, id) : preview;
    if (block.text.length + 1 > remaining)
      throw new RangeError(
        "Search reference exceeded the reserved output budget.",
      );
    visible.push({ input: entry, block, reference: id });
    remaining -= block.text.length + 1;
  }
  for (const size of EXPANSIONS) {
    for (const item of visible) {
      if (!item.block.clipped) continue;
      const next = render(item.input, size, item.reference);
      const growth = next.text.length - item.block.text.length;
      if (growth > remaining) continue;
      item.block = next;
      remaining -= growth;
    }
  }
  return { visible, omitted };
}

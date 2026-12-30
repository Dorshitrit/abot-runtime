import type { FetchedPage } from "./content.js";
import type { WebPluginErrorCode } from "./errors.js";
import type { LightSearchMetadata } from "./light/search-metadata.js";
import type { WebSourcesReceipt } from "./source-receipt-contract.js";

export type SearchHit = Readonly<{
  query: string;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  rank: number;
  providerDate?: string;
  publishedAt?: string;
  fetchedAt?: string;
}>;

export type QueryResult = Readonly<{
  query: string;
  hits: readonly SearchHit[];
  errorCode?: WebPluginErrorCode;
  error?: string;
}>;

export type SourceFetch = Readonly<{
  hit: SearchHit;
  page?: FetchedPage;
  errorCode?: WebPluginErrorCode;
  error?: string;
}>;

export type SearchCoverage = Readonly<{
  queriesRun: number;
  resultsFound: number;
  uniqueDomains: number;
  sourceFetchesAttempted: number;
  readableSources: number;
  partialSources: number;
  failedSourceFetches: number;
  readableChars: number;
  coverageStatus: "weak" | "partial" | "sufficient";
  outputTruncated: boolean;
}>;

export type SearchExecution = Readonly<{
  filterNotices?: readonly string[];
  webSources: WebSourcesReceipt;
  lightSearch?: LightSearchMetadata;
  queries: readonly string[];
  results: readonly QueryResult[];
  sourceFetches: readonly SourceFetch[];
  hits: readonly SearchHit[];
  coverage: SearchCoverage;
  content: string;
}>;

export type SearchOptions = Readonly<{
  /** Set by the request-bound handler, never accepted as a tool parameter. */
  fastLookup?: boolean;
  /** EA may follow an explicit site: operator, never an arbitrary query URL. */
  siteLookup?: boolean;
  startUrls?: readonly string[];
  language?: string;
  country?: string;
  from?: string;
  to?: string;
  includeDomains?: readonly string[];
  excludeDomains?: readonly string[];
  page?: number;
  discoveryOnly?: boolean;
  reference?: (url: string) => string;
}>;

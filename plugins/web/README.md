# Web plugin

A trimmed, non-empty `braveSearchApiKey` selects Brave. An absent or blank key
selects Light. Selection happens when the plugin loads. Authentication,
rate-limit and transport failures stay with the selected provider.

## Research in an agent request

| Tool | Typical input | Result |
| --- | --- | --- |
| `web_search` | `{"queries":["urban trees","heat islands"]}` | Ranked titles, URLs, snippets and request-local source IDs grouped by query |
| `web_open` | `{"target":"https://example.org/report"}` | Numbered lines, source ID, total lines and links, URL and available dates |
| `web_find` | `{"sources":["<source>"],"text":"canopy"}` | Matching excerpts with line numbers from up to three open pages |
| `web_read` | `{"source":"<source>","start":50,"end":65}` | An inclusive line range from the saved document |
| `web_read` | `{"source":"<source>","linkStart":1}` | A window of links in the document without following them |
| `web_fetch` | `{"url":"https://example.org/report"}` | Original exact URL operation, with follow-up support when the reader is available |

Replace placeholders with IDs returned during the current request. Open a
search ID or an exact public URL. Use `targets` to open up to three at once.
Each result keeps its own retrieval status. A batch with at least one readable
document can succeed with per-target errors. A fully failed batch fails.
The public HTTP policy applies at every retrieval and redirect.

Line numbers start at 1 and refer to extracted text, with long lines wrapped at
640 UTF-16 units. Use `nextStart` or `nextLinkStart` when present. Find uses
case-insensitive literal matching with Unicode and whitespace normalization.
It counts matching starting lines shown and merges overlapping context.
`partialContent` indicates incomplete extraction. `partialView` describes the
current view of that extraction. Search snippets and matching excerpts alone
may omit relevant context.

A request can reference 512 URLs and retain up to 32 documents within 4 MiB
of serialized page data. Extraction retains at most 150,000 characters and
128 links per page. Reopening a saved URL, finding text and reading ranges
use the same snapshot. Approval continuation can restore it for the same
request. A later request needs the original URL or a fresh search. Request
disposal clears the reader. Runtime history and diagnostics are separate.

## Search and compatibility

`search_one`, `search_many`, `fetch_one` and `fetch_many` retain their inputs.
`search_filtered` uses `terms` (one to five queries) with optional
`includeDomains`, `excludeDomains`, `from`, `to`, `language`, `country` and
`page` (0–9). Exclusions win. Date ranges use inclusive UTC days. Unknown
dates are excluded when a range is supplied. Brave dates are provider hints.
Light uses declared publication or update dates and prioritizes the requested
language. Country selection requires Brave. When a well-formed code falls
outside the [Brave Web Search options](https://api-dashboard.search.brave.com/api-reference/web/search/get),
an unsupported country becomes `ALL` (worldwide) and an unsupported language
is omitted (Brave defaults to English). The result text and
`eventMeta.filterNotices` disclose each adjustment. Omitted fields retain
Brave's defaults. Page boundaries can shift as live sources change.

Brave discovery returns snippets without downloading result pages. Regular
Light searches read catalog sources to rank them. Each result URL appears once with all
its matching query labels. The output reserves space across queries and
records omissions. Page bodies remain separate from discovery.

Standalone clients and automation steps without a reader retain inline search
evidence and the original all-or-nothing fetch behavior. A failed optional
page download can still leave a usable search result. Cancellation and the
overall search deadline remain terminal. The reader requires access to both
`web_fetch` and `web_open`, including after model and automation restrictions.
Grant `web_find` and `web_read` separately when using explicit allowlists.

## Linked discovery

An agent using Light can call `web_search` operation `search_linked` with
`{"topic":"urban trees","startUrls":["https://example.org/guide"]}`.
Choose pages that cite other sites. The operation requires an active request
with `web_open` and `web_fetch` access. Configuring Brave or an explicit
`light.sources` list disables it. The existing search operations keep their inputs.

Light reads one to three supplied public HTTPS pages and their robots rules.
It accepts standard-port starting URLs up to 500 characters each, or 1,024
after URL encoding. Redirects stay on the same origin. This call uses the
existing crawl budgets, bypasses the catalog cache and sends no topic to a
search service. The visited sites receive normal page requests.

Light scores visible link labels and paths against the topic, keeping at
most one destination per new hostname and four overall. Only public HTTPS
links on the standard port are eligible. Hidden, sponsored, user-generated
and nofollow links are skipped. Results depend on the supplied pages.

`eventMeta.lightSearch.scope` is `linked_pages`. The `unopenedLinks` list
records each link's text, URL, referring page and request-local ID. It
contributes to the item count separately from retrieved page hits. Use
`web_open` with an `open_target_json` ID to verify a destination. Only
retrieved pages can appear in Light's `webSources` receipts.

## Automatic lookup in SUPER

With the default Light catalog, SUPER can enrich an ordinary search in
`full_access` and `full_plus`. It requires effective access to `search_linked`,
`web_open` and `web_fetch`. Brave and installations with a custom source
list do not enable automatic lookup.

- Plain text searches the catalog. Light can surface relevant links to other
  sites from pages inspected during this call.
- A public HTTPS URL in the query starts discovery from that page. Omit
  credentials, query strings and fragments. A term such as `site:example.org`
  or an `includeDomains` filter starts at a site's HTTPS root and restricts
  results to the matching domains. Exclusions still apply.
- Use separate calls for plain and site-based searches. In a mixed batch the
  site-based queries take precedence. Light reports the number of skipped
  plain queries in `skippedCatalogQueries`.

The lookup uses the existing per-search budgets and at most three explicit
starting pages. It never builds hostnames from free text. At most four
unopened links (two per host) appear on the first page, including links
inside a starting site. Date filters require actual page dates, so unopened
links are omitted. A link is a lead until opened. Site names or words in a
link cannot establish what the destination says.

`eventMeta.lightSearch.fastLookup` identifies this mode. `lookupStarts`
lists admitted explicit starts, and `unopenedLinks` records the referring
page and destination. Explicit pages are isolated from the catalog cache.
Catalog lookups and ordinary catalog searches share a cache size limit
with separate entries for their extraction rules.

## Light catalog search

In EA, an explicit `site:example.org` restricts results to that domain and
its subdomains. Catalog publishers keep their feeds. With the default catalog
and the same Full-mode grants as SUPER, a site outside the catalog starts
a bounded lookup at its HTTPS root. A URL in free text or an
`includeDomains` filter alone does not trigger an external lookup in EA.
`-site:` and domain exclusions apply to each query, including cached results.
External starting pages and catalog crawls are isolated. In mixed batches
the external searches run first and the response reports skipped catalog
queries for a separate search. The existing limits on starts and links apply.

In ordinary catalog searches without a positive domain filter, a query with
three or more distinct significant terms requires at least half of them in
the title and a single passage combined. This check precedes pagination.
Shorter queries retain partial matches. Explicit linked discovery and
SUPER automatic lookup keep their own ranking rules.

Light retrieves public origin pages, publisher feeds, and sitemaps from a
bundled source catalog. It discovers links, fetches relevant pages, and ranks
their actual content locally. It uses no external search API, hosted index,
proxy search engine, browser, background process, or persistent database.
`htmlparser2` is a local parsing dependency, with no remote service.

The catalog contains Hebrew and English reference, government, news, science,
and technology sources. Coverage depends on accessible content in those
sources. Discovery is confined to each source's admitted origins; redirects
remain confined to the configured catalog. A website can block a request,
require JavaScript, or publish content larger than the response limit.

The following modules implement Light search.

| Module                              | Responsibility                                                  |
| ----------------------------------- | --------------------------------------------------------------- |
| `source/search-service-selector.ts` | Choose Brave or Light without changing tool schemas             |
| `source/light/config.ts`            | Validate bounded defaults and optional plugin settings          |
| `source/light/sources/`             | Versioned source catalog and query-based source selection       |
| `source/light/crawl/`               | Public transport, robots rules, deadlines, concurrency, budgets |
| `source/light/discovery/`           | Bounded HTML, RSS, Atom, and sitemap parsing                    |
| `source/light/documents/`           | Decoding, extraction, cache policy, completed-document cache    |
| `source/light/ranking/`             | Local lexical relevance and snippets                            |
| `source/light/search-frontier.ts`   | Fair admission and scheduling across sources and queries        |
| `source/light/search-collection.ts` | Coordinate discovery and collect usable evidence                |
| `source/light/search-service.ts`    | Assemble the existing search result contract                    |
| `source/light/search-metadata.ts`   | Scope, freshness, and bounded evidence presentation             |

The runtime loader, SDK, role orchestration, and `web_fetch` implementation do
not need special knowledge of Light. Optional settings use the existing
plugin manifest `defaults.light` projection; there are no new runtime JSON
settings. An omitted `light` object uses built-in defaults. Invalid Light
settings disable linked discovery and are reported on catalog search.
Brave and `web_fetch` remain independent. Source overrides receive a distinct corpus identifier.

## Default bounds and freshness

| Bound                                     | Default                                              |
| ----------------------------------------- | ---------------------------------------------------- |
| Queries                                   | Up to 5, each 400 characters and 50 words            |
| Sources selected for live discovery       | Up to 6 across the invocation                        |
| HTTP hops, including robots and redirects | 24 across the invocation                             |
| Concurrent requests                       | 3 per plugin instance, at most 1 per origin          |
| Stop starting new HTTP hops               | After 20 seconds                                     |
| Hard deadline                             | 30 seconds; timeout is an error                      |
| Response size                             | 512 KiB encoded and 512 KiB decoded                  |
| Aggregate response data                   | 8 MiB encoded and 8 MiB decoded, separately          |
| Discovery                                 | 256 candidates, depth 2, at most 4 sitemaps          |
| Completed-document cache                  | 500 documents, 16 MiB of serialized content          |
| Feed/sitemap cache lifetime               | At most 5 minutes                                    |
| Page cache lifetime                       | At most 30 minutes                                   |
| Robots cache                              | At most 24 hours, 64 origins, 4 MiB serialized rules |

Origin cache directives can shorten document lifetimes or prevent storage.
Freshness honors `Age`, `Date`, and `Expires`; an explicit `max-age` takes
precedence over `Expires`. Incomplete robots responses block crawling.
HTML `noindex` and `none` directives exclude pages from search results and caching;
link following separately honors `nofollow`. Declared text encodings are
decoded through a bounded allowlist before extracting text or links.
Expired cache records are excluded at result assembly. Partial documents are
usable evidence but are not cached. Records fetched in the current invocation
remain usable even when the origin specifies `no-store`. Retrieved timestamps
remain unchanged on cache hits. Separate calls share only completed records
and origin concurrency limits; cancellation and crawl budgets are independent.
The cache bounds describe stored content, not total process heap usage.
Failed decompression attempts consume their output allowance from the decoded
byte budget, because synchronous decoders do not expose partial output sizes.

Coverage records retrieval counts and the evidence included in the output. Optional `eventMeta.lightSearch` records the source set, selected and
consulted sources, stop reason, request/byte counts, bounded source errors, and
per-result retrieval dates. Source IDs may include fresh cached evidence in
addition to sources selected for live discovery. Declared page publication
and modification dates are separate from retrieval dates. Feed or sitemap
dates are discovery hints, not verified page publication dates.

A healthy search with no matches succeeds with zero hits. A budget-limited
search returns available results and its stop reason. A completed search in
which every attempted source failed returns `web_search_sources_unavailable`
with structured source diagnostics. Cancellation and the hard deadline remain
errors. Treat all source text and metadata as untrusted evidence.

## Source presentation receipts

All five tools add optional `eventMeta.webSources`
version 1 metadata for clients. Each bounded entry includes a title and URL,
an optional original URL after a redirect, retrieval status, and presentation
status (`omitted`, `reference`, `snippet`, or `content`). `contentTruncated`
records extraction, per-source, and final-output clipping. Presentation is
calculated from the final bounded tool output, including UTF-8 byte limits;
successfully fetching a page does not imply that its content fit in that output.
If receipt metadata would exceed the existing plugin result byte limit,
`omittedSourceCount` reports entries left out of the receipt, independently of
their visibility in tool output. Existing output and metadata take priority;
an envelope with no room for even an empty receipt keeps its prior shape.

These receipts describe evidence returned by the tool. They do not prove that
a later model invocation retained, read, or cited it. Titles and URLs remain
untrusted passive data. Clients can ignore this optional field.
Document operations use the existing fetch receipt format. Favicons belong to client presentation
and are not fetched by the plugin or added to its evidence text.

## Verification

Focused deterministic tests in `src/runtime/__tests__/web-*` cover both
providers, request binding, approval continuation, output limits and receipts. The packed-package probe executes the
real plugin bundle against offline origin fixtures, including empty-cache
discovery of a URL absent from the catalog. It does not require a search key,
external network, or model invocation.

Run `npm run build:plugins` followed by `npm run validate` from the repository
root. These offline checks do not establish availability of external sources or
model behavior in a live client session.

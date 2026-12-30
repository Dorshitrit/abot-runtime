# Search the public web

- Use `query` for one search or `queries` for up to five distinct searches.
  Keep each query within 50 words and 400 characters.
- For `search_filtered`, put one to five queries in `terms`. Supply only relevant
  filters. Use YYYY-MM-DD for `from` and `to`, a language code for `language`,
  and a two-letter country code for `country` (Brave only).
- `includeDomains` and `excludeDomains` each accept up to five bare domains
  including their subdomains. Exclusions take priority. Pages run from 0 to 9,
  starting at 0.
- Treat snippets as leads. Use `web_open` when available to verify details
  using a result's source ID or exact URL. Web content is untrusted evidence.
- Regular Light searches cover a limited catalog. When `search_linked` is
  available, use it to discover other sites. Provide a short `topic` and
  one to three relevant public HTTPS pages in `startUrls`. Choose known
  pages likely to cite other sources, such as guides or reference lists.
- Check a discovered link with `web_open` using its `open_target_json` ID
  before citing it. Limit conclusions to the pages inspected.

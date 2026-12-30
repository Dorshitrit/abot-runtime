# Find text in open pages

- Supply one to three source IDs from pages opened in this request in `sources`.
- Put a literal phrase of up to 256 characters in `text`. Matching ignores case.
- `start` is the first line to search, defaulting to 1. Use the returned line
  numbers with `web_read` for a full section or a requested range. Matches
  are excerpts and may skip intervening lines.

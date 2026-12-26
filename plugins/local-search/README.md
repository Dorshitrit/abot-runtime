# Local Search

Searches file names, folder names and file contents on Linux, macOS and native Windows using
bundled ripgrep. Paths remain relative to the configured agent work directory;
`workspace/...` selects configured workspace sources. Absolute paths and
request-specific roots use the same Runtime authorization checks.

In `names` and `both`, each file whose name or parent folder name matches
appears once among path matches. Empty directories do not appear.
`path: "."` selects the current root. `query: "."` searches for a literal dot.
Results are file paths and, for content matches, the single lines that contain
the query. The plugin returns no more of a file than its matching lines.

The existing query modes, literal matching, 200-result ceiling, bounded streamed
records, output budget and ten-second search deadline apply on every platform.
Inherited ripgrep configuration is ignored. Search does not execute project
scripts or modify files. Directory links are not followed by ripgrep.

Local Search participates in EA's `search_local_data` through the
`search_file_names` operation (`local_name_search_v1`). It returns up to eight
matching paths under the authorized directory and flags truncated results.
It excludes dotfiles and hidden directories and never returns file contents.

## Windows requirements

Built-in Windows PowerShell and its C# helper hold the selected path and its
ancestors open while the search runs. Their identities are checked before
starting ripgrep. Moving or replacing that path is temporarily blocked until
the search finishes; a selected individual file is also protected against
writes while it is being searched.

The helper uses the same Job Object mechanism as EXEC. Cancellation, timeout
and reaching the result limit terminate its child processes. This requires no
Companion, WSL, Docker, elevation, policy bypass or separately installed shell.
If policy blocks the helper, `local_search_windows_unavailable` tells the model
not to retry or bypass the restriction. Failure to retain the path authority
returns `local_search_authority_unavailable` and no partial results.

Linux retains its descriptor-based execution; macOS retains its existing
directory-authority bridge. Windows support does not change those paths.

## Optional local name search

EA offers `search_local_data` on each decision when the current request can
query at least two sources in one batch. The model chooses whether to use it.
Sources share one query. Each keeps its own access checks, approval policy and
result. No inventory is sent automatically.

To participate, declare one ordinary operation per capability with
`"protocol": "local_name_search_v1"`. Its closed input object requires only
`query`, a string of 1–120 characters. An optional string `path` must use
a `worker_working_directory` binding with default `"."` and maximum length
of 4096 or less. The host supplies the directory. Use a fixed discriminator
when the same handler serves other operations. The operation must only look
up accessible names. A catalog group alone never enrolls an operation.

Return `localNameSearchResult(names, truncated)` from the SDK. Its JSON content
contains `matches` and `truncated`. Supply complete names or relative paths
only, omitting contents, rows and notes. Each source can return up to eight
names within a 2,400-character JSON page. Set `truncated` when more may exist.
Report errors as failures. An incomplete search cannot establish absence.

These operations are private to the joint EA action. Keep your standalone
search operation for other callers. Older runtimes with strict manifest
validation reject the optional `protocol` field. Omit it when targeting those
versions. See [Local Search](./plugin.json) for an example.

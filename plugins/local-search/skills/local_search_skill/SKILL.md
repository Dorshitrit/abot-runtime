# Local Search Tool Instructions

Use `local_search` when the relevant file or exact content location is not yet
known. To locate it, prefer this bounded search over broad directory walks or
opening files one by one. The search returns only paths and single matching
lines, never the rest of a file. When the request needs what a found file says
and the returned lines do not show it, read that file with a capability that
reads files instead of guessing more phrases.

Use `names` to find files by file or folder name, `content` for an exact phrase,
or `both` for either. A matching folder returns the files beneath it. Empty
folders do not appear. The query is literal, including a dot.

`path` is relative to the current Worker root. Omit it or use `.` to search that
root; do not repeat the root directory name. Use a relative subpath only when
you need to narrow the search, or `workspace/...` for configured workspace
sources. Every filename and content match includes its complete logical target
path, including a selected subdirectory or `workspace/` prefix, so it can be
used directly by another capability. Results never expose physical host paths.
The reported search scope deliberately does not echo its effective path;
continue to use `.` relative to the current Worker root. The search is bounded,
read-only, and must never reach outside configured agent data roots.

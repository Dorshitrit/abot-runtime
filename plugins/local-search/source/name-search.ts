import { posix } from "node:path";
import {
  failureResult,
  LOCAL_NAME_SEARCH_LIMIT,
  LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH,
  localNameSearchResult,
  localNameSearchTerms,
  readRequiredString,
  type RuntimePluginLoadContext,
} from "../../../src/plugin-sdk/index.js";
import { qualifyMatchPath, resolveSearchRoot, type SearchRoot } from "./paths.js";
import { escapeRgGlobLiteral, rgGlobArgs, runRipgrepPathSearch } from "./ripgrep.js";

/** Both the regular tool and name-only discovery use one bounded, authorized traversal. */
export async function findNamePaths(
  context: RuntimePluginLoadContext,
  root: SearchRoot,
  terms: readonly string[],
  caseSensitive: boolean,
  limit: number,
  signal?: AbortSignal,
  scope: "file_paths" | "visible_filenames" = "file_paths",
) {
  if (root.isFile) {
    const filename = posix.basename(root.target.logicalPath);
    const matches = terms.some(term => caseSensitive
      ? filename.includes(term)
      : filename.toLowerCase().includes(term.toLowerCase()));
    return { names: matches ? [qualifyMatchPath(context, root, filename)] : [], truncated: false };
  }
  const flag = caseSensitive ? "--glob" : "--iglob";
  const globs = terms.flatMap(term => {
    const pattern = `*${escapeRgGlobLiteral(term)}*`;
    // A single traversal returns a file once even when both it and a parent match.
    return scope === "file_paths"
      ? [flag, pattern, flag, `**/${pattern}/**`]
      : [flag, pattern];
  });
  // rg groups --iglob after --glob. Keep exclusions last in the same group.
  const filters = [
    ...globs,
    ...rgGlobArgs(flag),
    ...(scope === "visible_filenames" ? [flag, "!**/.*"] : []),
  ];
  const result = await runRipgrepPathSearch(
    ["--files", "--null", "--hidden", ...filters, "--", root.commandTarget],
    root.commandDirectory,
    limit,
    signal,
    root.directoryAuthority,
  );
  return {
    names: result.items.map(item => qualifyMatchPath(context, root, item)),
    truncated: result.truncated,
  };
}

export async function lookupVisibleNames(
  context: RuntimePluginLoadContext,
  rawQuery: unknown,
  path: unknown,
  signal?: AbortSignal,
) {
  let root: SearchRoot | undefined;
  try {
    const query = readRequiredString(rawQuery, {
      name: "query",
      maxLength: LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH,
    });
    const terms = localNameSearchTerms(query);
    if (terms.length === 0) throw new Error("A search term is required.");
    root = await resolveSearchRoot(context, path);
    if (root.target.logicalPath.split("/").some(part => part.startsWith(".") && part !== ".")) {
      throw new Error("Name discovery requires a visible search root.");
    }
    const result = await findNamePaths(
      context, root, terms, false, LOCAL_NAME_SEARCH_LIMIT, signal, "visible_filenames",
    );
    return localNameSearchResult(result.names, result.truncated);
  } catch {
    return failureResult({
      errorCode: "source_lookup_incomplete",
      message: "Filename search incomplete.",
    });
  } finally {
    await root?.close().catch(() => undefined);
  }
}

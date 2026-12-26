/** Shared discovery vocabulary. A group never grants access or changes an operation's effect. */
export enum CoreCatalogGroup {
  READ = "read",
  WRITE = "write",
  EXEC = "exec",
  SEARCH_LOCAL_DATA = "search_local_data",
  SEARCH_WEB = "search_web",
}

// Keep standard values visible to editors while accepting custom group IDs.
export type ToolCatalogGroup = CoreCatalogGroup | (string & Record<never, never>);
export const TOOL_CATALOG_GROUP_ID_MAX_LENGTH = 128;

export function isToolCatalogGroupId(input: unknown): input is ToolCatalogGroup {
  return (
    typeof input === "string" &&
    input.length > 0 &&
    input.length <= TOOL_CATALOG_GROUP_ID_MAX_LENGTH &&
    /^[a-z0-9][a-z0-9._-]*$/u.test(input)
  );
}

/** Keep omission distinct from an empty list so each caller can apply its own fallback. */
export function parseToolCatalogGroups(value: unknown, path: string): ToolCatalogGroup[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${path} must be a non-empty array`);
  }
  const groups = value.map((group, index) => {
    if (!isToolCatalogGroupId(group)) {
      throw new Error(`${path}.${index} is not a valid catalog group id`);
    }
    return group;
  });
  if (new Set(groups).size !== groups.length) {
    throw new Error(`${path} must not contain duplicates`);
  }
  return groups;
}

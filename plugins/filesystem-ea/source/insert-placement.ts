import { fail } from "../../filesystem/source/errors.js";

export type InsertPlacement = "inline" | "new_line";

export function isInsertPlacement(value: unknown): value is InsertPlacement {
  return value === "inline" || value === "new_line";
}

/** Capture the two joins from the verified source, without retaining the file for authoring. */
export function prepareInsertion(content: string, offset: number, placement: unknown) {
  if (!isInsertPlacement(placement))
    return fail("ea_placement_invalid", "Choose inline or new_line for the insertion.");
  if (placement === "inline") return { placement, end: offset, compose: (body: string) => body };

  const newline = content.match(/\r?\n/)?.[0] ?? "\n";
  // Byte windows may end inside CRLF. Keep that original pair together.
  const splitsPair = content[offset - 1] === "\r" && content[offset] === "\n";
  const end = splitsPair ? offset + 1 : offset;
  const lineStart = end === 0 || (end === 1 && content[0] === "\uFEFF") || content[end - 1] === "\n";
  const prefix = lineStart ? "" : newline;
  const suffix = insertionSuffix(content, end, lineStart, newline);
  return {
    placement, end,
    compose(body: string) {
      // Only the outside line endings are owned by the join. Preserve indentation,
      // intentional internal blank lines and literal backslash sequences.
      const normalized = body.replaceAll("\r\n", "\n");
      let start = 0;
      let last = normalized.length;
      while (normalized[start] === "\n") start++;
      while (last > start && normalized[last - 1] === "\n") last--;
      if (last === start) return "";
      return prefix + normalized.slice(start, last).replaceAll("\n", newline) + suffix;
    },
  };
}

function insertionSuffix(content: string, end: number, lineStart: boolean, newline: string) {
  if (end === content.length) return content.endsWith("\n") ? newline : "";
  if (lineStart) return newline;
  if (content.startsWith("\n", end) || content.startsWith("\r\n", end)) return "";
  return newline;
}

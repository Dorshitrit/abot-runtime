import { expect, test } from "vitest";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { findToolMatches } from "../orchestration/capability-adapters/tool-search.js";
import { stableReadCapability } from "./support/stable-decision-fixture.js";

const tool = (capabilityId: string, summary: string): CapabilityDescriptor => ({ ...stableReadCapability, capabilityId, summary });

test("matches complete words across registry fields and ignores connecting words", () => {
  const relevant = tool("observe_alpha", "Inspect an account.");
  const adjacent = tool("observe_beta", "Accounts payable handles cashflow.");
  const highPriority = { operationId: adjacent.capabilityId, toolName: "archive", pluginName: "cabin",
    summary: adjacent.summary, catalogGroups: ["read"], effect: "read_only" as const, priority: 2 };
  const search = (query: string) => findToolMatches([relevant, adjacent], query, [highPriority]);
  expect(search("acc")).toEqual([]);
  expect(search("flow")).toEqual([]);
  expect(search("bin")).toEqual([]);
  expect(search("in a and the")).toEqual([]);
  expect(search("account")).toEqual([adjacent, relevant]);
  expect(search("OBSERVE_ALPHA")).toEqual([relevant]);
});

test.each([
  ["match", "matches"], ["cache", "caches"], ["entry", "entries"], ["key", "keys"], ["box", "boxes"], ["class", "classes"],
])("finds %s and %s in either direction", (word, plural) => {
  const singularHit = tool("one_source", word);
  const pluralHit = tool("many_sources", plural);
  const catalog = [singularHit, pluralHit];
  expect(findToolMatches(catalog, word)).toEqual(catalog);
  expect(findToolMatches(catalog, plural)).toEqual(catalog);
});

test("does not turn a fragment of a singular subject into a match", () => {
  expect(findToolMatches([tool("observe_alpha", "Inspect the cache.")], "cach")).toEqual([]);
  expect(findToolMatches([tool("observe_beta", "Inspect financial matches.")], "atches")).toEqual([]);
  expect(findToolMatches([tool("observe_gamma", "Inspect מקור.")], "מקו")).toEqual([]);
  expect(findToolMatches([tool("observe_delta", "Inspect מקור.")], "מקור")).toHaveLength(1);
});

test("retains both requested action families and ranks their own inflected subjects", () => {
  const byBox = tool("match_container", "Locate a box.");
  const byCache = tool("match_storage", "Locate caches.");
  const trimClass = tool("trim_buckets", "Remove a class.");
  const trimFiles = tool("trim_entries", "Remove a file.");
  const catalog = [byBox, trimClass, byCache, trimFiles];
  const top = findToolMatches(catalog, "matches cache and trims files").slice(0, 2);
  expect(top).toEqual(expect.arrayContaining([byCache, trimFiles]));
});

test("a subject narrows a single action without disabling bare verbs or description matches", () => {
  const record = tool("read_records", "Read a ledger.");
  const edit = tool("edit_record", "Update the ledger.");
  const other = tool("read_status", "Read the current status.");
  const list = [record, edit, other];
  expect(findToolMatches(list, "read records")).toEqual([record, edit]);
  expect(findToolMatches(list, "read ledger")).toEqual([record, edit]);
  expect(findToolMatches(list, "read")).toEqual([record, other]);
  expect(findToolMatches(list, "read unknown")).toEqual([record, other]);
});

test("keeps repeated action boundaries when assigning later subjects", () => {
  const overall = tool("catalog_match_trim_crates_boxes", "Catalog.");
  const first = tool("match_crates", "Crates.");
  const second = tool("match_boxes", "Boxes.");
  const third = tool("trim_crates", "Crates.");
  const fourth = tool("trim_boxes", "Boxes.");
  expect(findToolMatches([overall, first, second, third, fourth], "match trim crates match boxes").slice(0, 3))
    .toEqual([overall, second, third]);
});

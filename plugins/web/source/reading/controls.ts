import {
  readBoundedInteger,
  readRequiredString,
  readStringArray,
  type ToolCallAdapter,
} from "../../../../src/plugin-sdk/index.js";
import type { ReadingStore } from "./store.js";

type Params = Record<string, unknown>;
function checkFields(p: Params, keys: string[]) {
  if (Object.keys(p).some((key) => !keys.includes(key)))
    throw new TypeError("Unknown web parameter.");
}
function positive(value: unknown, name: string, max = 150000) {
  return readBoundedInteger(value, { name, minimum: 1, maximum: max });
}
export function openTargets(p: Params, store: ReadingStore) {
  checkFields(p, ["target", "targets"]);
  if ((p.target === undefined) === (p.targets === undefined))
    throw new TypeError("Choose target or targets.");
  const targets = readStringArray(
    p.target === undefined ? p.targets : [p.target],
    { name: "targets", minItems: 1, maxItems: 3, maxItemLength: 4096 },
  );
  return [...new Set(targets.map(store.resolveTarget))];
}

export function findControls(p: Params) {
  checkFields(p, ["sources", "text", "start"]);
  return {
    sources: readStringArray(p.sources, {
      name: "sources",
      maxItemLength: 64,
      minItems: 1,
      maxItems: 3,
    }),
    text: readRequiredString(p.text, { name: "text", maxLength: 256 }),
    start: positive(p.start ?? 1, "start"),
  };
}
export function readControls(p: Params) {
  checkFields(p, ["source", "start", "end", "linkStart"]);
  const start = positive(p.start ?? 1, "start");
  const end = p.end == null ? undefined : positive(p.end, "end");
  if (end !== undefined && end < start)
    throw new TypeError("End must be at least start.");
  const linkStart =
    p.linkStart == null ? undefined : positive(p.linkStart, "linkStart", 128);
  if (linkStart && (p.start != null || p.end != null))
    throw new TypeError("Read either lines or links.");
  return {
    source: readRequiredString(p.source, { name: "source", maxLength: 64 }),
    start,
    end,
    linkStart,
  };
}
export function readingAdapter(
  tool: string,
  store?: ReadingStore,
): ToolCallAdapter {
  const validateCall: ToolCallAdapter["validateCall"] = ({ params }) => {
    if (!store)
      return {
        error: "Web document references require an active agent request.",
        repairHint: "Use web_fetch for a standalone URL.",
      };
    try {
      if (tool === "web_open") openTargets(params, store);
      if (tool === "web_find") findControls(params);
      if (tool === "web_read") readControls(params);
      return null;
    } catch {
      return {
        error: "Invalid web reading controls or expired source.",
        repairHint:
          "Use exact sources from this request. For opening, supply exact public URLs or search IDs. Use positive line numbers.",
      };
    }
  };
  if (!store || tool !== "web_open") return { validateCall };
  return {
    validateCall,
    executionBinding: ({ params }) => {
      const targets = openTargets(params, store);
      return {
        identity: JSON.stringify(targets),
        metadata:
          targets.length === 1
            ? { displayTarget: targets[0] }
            : {
                displayTarget: targets
                  .map((url) => new URL(url).host)
                  .join(", "),
                webOpenTargets: targets,
              },
      };
    },
  };
}

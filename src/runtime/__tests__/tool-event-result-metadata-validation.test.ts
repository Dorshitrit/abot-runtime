import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { parseEventResultMetadata } from "../../capabilities/tool-definition-validator/event-result-metadata.js";
import { parseEventPresentation } from "../../capabilities/tool-definition-validator/event-presentation.js";
import { parseAgentPluginManifest } from "../plugins/manifest-validator.js";

const PROJECTION = { outputPreview: { path: "content", kind: "preview" } };

describe("result presentation declaration validation", () => {
  test.each([
    "filesystem",
    "memory",
    "local-search",
    "project-orientation",
    "json-inspector",
    "code-outline",
    "document-reader",
  ])("accepts packaged %s declarations through both validators", (name) => {
    const raw = JSON.parse(readFileSync(`plugins/${name}/plugin.json`, "utf8"));
    const manifest = parseAgentPluginManifest(raw, name);
    const capabilities = manifest.extensions["ai.abot.runtime"].capabilities;
    for (const [capabilityId, capability] of Object.entries(capabilities)) {
      if (!capability.eventPresentation) continue;
      expect(
        parseEventPresentation(capabilityId, capability.eventPresentation),
      ).toEqual(capability.eventPresentation);
    }
  });

  test("keeps old presentation declarations unchanged", () => {
    const legacy = { metadata: { path: { param: "path", kind: "string" } } };
    expect(parseEventPresentation("reader", legacy)).toEqual(legacy);
  });

  test("passes a valid result declaration through the definition parser", () => {
    expect(
      parseEventPresentation("reader", {
        metadata: {},
        resultMetadata: PROJECTION,
      }),
    ).toEqual({ metadata: {}, resultMetadata: PROJECTION });
  });

  test("accepts bounded output JSON selectors through both declaration validators", () => {
    const projection = {
      title: { path: "content", jsonPath: "sources.0.displayName", kind: "preview" },
      count: { path: "content", jsonPath: "omittedCount", kind: "number" },
      flag: { path: "content", jsonPath: "complete", kind: "boolean" },
    };
    expect(parseEventPresentation("reader", { metadata: {}, resultMetadata: projection }))
      .toEqual({ metadata: {}, resultMetadata: projection });
    const raw = JSON.parse(readFileSync("plugins/memory/plugin.json", "utf8"));
    raw.extensions["ai.abot.runtime"].capabilities.memory_get.eventPresentation.resultMetadata = projection;
    expect(parseAgentPluginManifest(raw, "memory").extensions["ai.abot.runtime"]
      .capabilities.memory_get.eventPresentation?.resultMetadata).toEqual(projection);
  });

  test.each([
    null,
    [],
    { outputPreview: { path: "content", kind: "string" } },
    ...[null, undefined, 3, false, {}, "", "sources..name", "sources.01.name", "sources.256.name",
      "sources.-1.name", "sources.*.name", "sources[0].name", "a.b.c.d.e",
      "__proto__", "sources.0.constructor", "prototype.name"].map(jsonPath => ({
        title: { path: "content", jsonPath, kind: "preview" },
      })),
    { title: { path: "data.itemCount", jsonPath: "name", kind: "preview" } },
    { outputPreview: { path: "params.content", kind: "preview" } },
    { outputPreview: { path: "data.__proto__.value", kind: "preview" } },
    { outputPreview: { path: "data.constructor.name", kind: "preview" } },
    { outputPreview: { path: "data.a.b.c.d", kind: "preview" } },
    { outputPreview: { path: "data", kind: "preview" } },
    { outputPreview: { path: "content", kind: "preview", maxChars: 1_000_000 } },
    {
      outputPreview: { path: "content", kind: "preview" },
      outputPreviewTruncated: { path: "data.truncated", kind: "boolean" },
    },
    Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [
        `p${index}`,
        { path: "content", kind: "preview" },
      ]),
    ),
  ])("rejects invalid mappings in the shared validator: %j", (value) => {
    expect(() => parseEventResultMetadata(value, "resultMetadata")).toThrow();
    expect(() =>
      parseEventPresentation("reader", { metadata: {}, resultMetadata: value }),
    ).toThrow();
    const raw = JSON.parse(readFileSync("plugins/memory/plugin.json", "utf8"));
    raw.extensions[
      "ai.abot.runtime"
    ].capabilities.memory_get.eventPresentation.resultMetadata = value;
    expect(() => parseAgentPluginManifest(raw, "memory")).toThrow();
  });
});

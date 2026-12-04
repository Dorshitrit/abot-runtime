import { describe, expect, it } from "vitest";
import { buildModuleGraph, findUnreachableModules } from "../../../scripts/source-usage/module-graph.js";
import { packageScriptEntrypoints } from "../../../scripts/source-usage/entrypoints.js";

function orphaned(files: Record<string, string>, roots = ["src/main.ts"]) {
  return findUnreachableModules(buildModuleGraph(Object.entries(files).map(([path, text]) => ({ path, text }))), roots);
}

describe("production source reachability", () => {
  it("roots executable commands without exempting disconnected script helpers", () => {
    const files = { "scripts/run.ts": "import './live.js';", "scripts/live.ts": "",
      "scripts/orphan.ts": "import '../src/old.js';", "src/old.ts": "" };
    const roots = packageScriptEntrypoints({ run: "tsx scripts/run.ts --flag" }, new Set(Object.keys(files)));
    expect(roots).toEqual(["scripts/run.ts"]);
    expect(orphaned(files, roots)).toEqual(["scripts/orphan.ts", "src/old.ts"]);
  });
  it("roots plugin commands relative to their owning package", () => {
    expect(packageScriptEntrypoints({ build: "node scripts/build.mjs" },
      new Set(["plugins/example/scripts/build.mjs", "plugins/example/scripts/helper.mjs"]), "plugins/example"))
      .toEqual(["plugins/example/scripts/build.mjs"]);
  });
  it("rejects a test-only implementation and an isolated cycle", () => {
    expect(orphaned({ "src/main.ts": "", "src/old.ts": "export const old = 1;",
      "src/old.test.ts": "import { old } from './old.js';",
      "src/a.ts": "import './b.js';", "src/b.ts": "import './a.js';" }))
      .toEqual(["src/a.ts", "src/b.ts", "src/old.ts"]);
  });
  it("follows imports, re-exports, and literal dynamic loading", () => {
    expect(orphaned({ "src/main.ts": "export * from './facade.js'; import('./dynamic.js'); require('./required.js');",
      "src/facade.ts": "export * from './implementation.js';", "src/implementation.ts": "",
      "src/dynamic.ts": "", "src/required.ts": "" })).toEqual([]);
  });
  it("keeps declarations and types consumed through a live browser module", () => {
    expect(orphaned({ "src/main.ts": "import './view.js';", "src/view.js": "",
      "src/view.d.ts": "export type State = import('./state.js').State;",
      "src/state.ts": "export interface State { id: string; }" })).toEqual([]);
  });
  it("recognizes a literal URL used to spawn a process or worker", () => {
    expect(orphaned({ "src/main.ts": "new URL('./worker.js', import.meta.url);", "src/worker.ts": "" })).toEqual([]);
  });
  it("preserves an explicitly declared external compatibility entrypoint", () => {
    expect(orphaned({ "src/main.ts": "", "src/compat.ts": "export * from './old-api.js';",
      "src/old-api.ts": "" }, ["src/main.ts", "src/compat.ts"])).toEqual([]);
  });
  it("does not promote dependencies through an accidentally imported test", () => {
    expect(orphaned({ "src/main.ts": "import './old.test.js';", "src/old.test.ts": "import './old.js';",
      "src/old.ts": "" })).toEqual(["src/old.ts"]);
  });
});

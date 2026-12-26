import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { fileContinuationFixture } from "./support/execution-file-continuation-fixture.js";

type Fixture = Awaited<ReturnType<typeof fileContinuationFixture>>;

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

async function nestedFixture(): Promise<Fixture> {
  const f = await fileContinuationFixture();
  for (const capabilityId of ["nested.outer", "nested.inner"]) {
    f.capabilities.push({ ...f.capabilities[0]!, capabilityId, summary: capabilityId, effect: "observation" });
  }
  await f.handoff(["nested.outer"]);
  return f;
}

async function expectBlocked(f: Fixture) {
  const before = JSON.stringify(f.ledger.current());
  await expect(runRequestRunner(f.request, { durableApproval: true, continuation: f.checkpoint() }))
    .rejects.toThrow("execution_file_handoff_approval_incompatible");
  expect(f.restore).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
  expect(JSON.stringify(f.ledger.current())).toBe(before);
}

test.each(["dependency.operation", "nested.inner", "nested.outer", "document.write"])(
  "a retired nested writer chain blocks approval at %s", async parked => {
    const f = await nestedFixture();
    await f.handoff(["nested.inner"], "outer.txt", 0, "nested.outer");
    await f.handoff(["dependency.operation"], "inner.txt", 0, "nested.inner");
    for (const [id, path] of [
      ["dependency.operation", "dependency.txt"], ["nested.inner", "inner.txt"],
      ["nested.outer", "outer.txt"], ["document.write", "report.txt"],
    ] as const) {
      const executionId = await f.begin(id, path);
      if (id === parked) break;
      await f.settle(executionId);
    }
    await expectBlocked(f);
  },
);

test.each(["observation", "mutation", "mixed"] as const)(
  "a nested %s cannot authorize a parent write, even after a second request", async effect => {
    const f = await nestedFixture();
    await f.handoff(["dependency.operation"], "outer.txt", 0, "nested.outer", effect);
    await f.settle(await f.begin("dependency.operation", "dependency.txt", effect));
    await f.handoff(["dependency.second"], "outer.txt", 0, "nested.outer", effect);
    await f.settle(await f.begin("dependency.second", "second.txt", effect));
    await f.settle(await f.begin("nested.outer", "outer.txt", effect));
    await f.begin("document.write", "report.txt");
    await expectBlocked(f);
  },
);

test("a legacy batch collapsed to one auxiliary still blocks its approval", async () => {
  const f = await fileContinuationFixture();
  await f.handoff(["dependency.operation", "dependency.operation"]);
  await f.begin();
  await expectBlocked(f);
});

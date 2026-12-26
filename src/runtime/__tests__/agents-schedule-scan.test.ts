import { afterEach, expect, test, vi } from "vitest";
import { createAgentScheduleRunner } from "../agents/schedule-runner.js";
import { AgentScheduleStore } from "../agents/schedule-store.js";
import { agentsScheduleFixture } from "./support/agents-schedule-fixture.js";

const fixtures: Awaited<ReturnType<typeof agentsScheduleFixture>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) await f.dispose();
});

async function scanFixture(intervalMs: number | null = null, maxOccurrences = 1) {
  const f = await agentsScheduleFixture(intervalMs, maxOccurrences);
  fixtures.push(f);
  const store = new AgentScheduleStore(f.filename);
  const runner = createAgentScheduleRunner(store, {
    filename: f.filename,
    now: f.now,
    application: { detail: f.get, send: f.send },
  }, () => false);
  const original = store.transaction.bind(store);
  const transactions = vi.spyOn(store, "transaction");
  const beginWork = vi.fn();
  function afterScan(intervene: () => Promise<unknown>) {
    transactions.mockImplementationOnce(async (operation) => {
      const snapshot = await original(operation);
      // The scan has released its lock. Another owner commits before claimDue.
      await intervene();
      return snapshot;
    });
  }
  return { ...f, transactions, beginWork, afterScan, tick: () => runner.tick(beginWork) };
}

test.each([0, 1, 10])("one idle journal transaction with %i future schedules", async (count) => {
  const f = await scanFixture();
  for (let i = 0; i < count; i++) {
    await f.service.create({ ...f.input, id: `future-${i}` });
  }
  f.get.mockClear();
  await f.tick();
  expect(f.transactions).toHaveBeenCalledOnce();
  expect(f.beginWork).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("inactive schedules and an unresolved earlier claim do not reopen the journal", async () => {
  const f = await scanFixture(60_000, 2);
  await f.service.create(f.input);
  const cancelled = await f.service.create({ ...f.input, id: "cancelled" });
  await f.service.cancel(cancelled.id, cancelled.revision);
  await f.service.create({ ...f.input, id: "paused" });
  f.advance(1000);
  await f.claim();
  f.get.mockRejectedValueOnce(new Error("Agent unavailable"));
  await f.service.tick();
  expect((await f.service.list()).find(entry => entry.id === "paused")).toMatchObject({
    status: "awaiting_user_decision", nextRunAt: f.input.startAt,
  });
  f.advance(60_000);
  await f.tick();
  expect(f.transactions).toHaveBeenCalledOnce();
  expect(f.beginWork).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

test("a mixed scan reopens the journal only to claim and admit due work", async () => {
  const f = await scanFixture();
  await f.service.create({ ...f.input, id: "future", startAt: new Date(f.now() + 1001).toISOString() });
  await f.service.create(f.input);
  f.advance(1000);
  await f.tick();
  expect(f.transactions).toHaveBeenCalledTimes(3);
  expect(f.beginWork).toHaveBeenCalledOnce();
  expect(f.send.mock.calls.map(([, input]) => input.messageId)).toEqual(["agent-schedule:schedule-a:1"]);
  f.advance(1);
  await f.tick();
  expect(f.transactions).toHaveBeenCalledTimes(6);
  expect(f.send.mock.calls[1]?.[1].messageId).toBe("agent-schedule:future:1");
});

test.each(["cancel", "reschedule", "dispatch"])("a concurrent %s wins between scan and claim", async (action) => {
  const f = await scanFixture();
  const record = await f.service.create(f.input);
  f.advance(1000);
  f.afterScan(async () => {
    if (action === "cancel") return f.service.cancel(record.id, record.revision);
    if (action === "dispatch") return f.service.tick();
    return f.service.update(record.id, record.revision, {
      ...f.input, startAt: new Date(f.now() + 1000).toISOString(),
    });
  });
  await f.tick();
  expect(f.transactions).toHaveBeenCalledTimes(2);
  expect(f.beginWork).not.toHaveBeenCalled();
  const accepted = action === "dispatch" ? 1 : 0;
  expect(f.send).toHaveBeenCalledTimes(accepted);
  expect((await f.service.list())[0]?.occurrences).toHaveLength(accepted);
});

test("skipping an overdue occurrence never claims its future successor early", async () => {
  const f = await scanFixture(60_000, 2);
  await f.service.create(f.input);
  f.advance(31_001);
  await f.tick();
  expect(f.send).not.toHaveBeenCalled();
  expect((await f.service.list())[0]?.occurrences.map(entry => entry.status)).toEqual(["skipped"]);
  f.advance(29_999);
  await f.tick();
  expect(f.send.mock.calls.map(([, input]) => input.messageId)).toEqual(["agent-schedule:schedule-a:2"]);
});

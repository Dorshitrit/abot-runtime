import { readFile, writeFile } from "node:fs/promises";
import { afterEach, expect, test } from "vitest";
import { agentsScheduleFixture } from "./support/agents-schedule-fixture.js";
const fixtures: Awaited<ReturnType<typeof agentsScheduleFixture>>[] = [];
afterEach(async () => { for (const f of fixtures.splice(0)) await f.dispose(); });
async function legacyFixture(claimed = false) {
  const f = await agentsScheduleFixture(); fixtures.push(f); await f.service.create(f.input);
  if (claimed) { f.advance(1000); await f.claim(); }
  const legacy = JSON.parse(await readFile(f.filename, "utf8"));
  legacy.schemaVersion = 1; legacy.schedules[0].agentId = "spark";
  const bytes = JSON.stringify(legacy); await writeFile(f.filename, bytes);
  f.setDetail({ ...f.detail(), agent: { ...f.detail().agent, id: "abot" } });
  return { ...f, bytes, legacy };
}

test("legacy coordinator schedules project to ABot without rewriting durable bytes or authority", async () => {
  const f = await legacyFixture(); const [projected] = await f.service.list("abot");
  expect(projected).toEqual({ ...f.legacy.schedules[0], agentId: "abot" });
  expect(await readFile(f.filename, "utf8")).toBe(f.bytes);
  f.advance(1000); await f.service.tick();
  expect(f.send).toHaveBeenCalledExactlyOnceWith("abot", expect.objectContaining({ messageId: "agent-schedule:schedule-a:1", expectedAgentRevision: 1 }));
  expect(JSON.parse(await readFile(f.filename, "utf8"))).toMatchObject({ schemaVersion: 3,
    schedules: [{ agentId: "abot", binding: f.legacy.schedules[0].binding, occurrences: [{ status: "accepted", binding: f.legacy.schedules[0].binding }] }] });
});

test("migration preserves claimed occurrence identity and reconciles the migrated message without replay", async () => {
  const f = await legacyFixture(true); const occurrence = f.legacy.schedules[0].occurrences[0];
  f.setDetail({ ...f.detail(), messages: [{ id: occurrence.messageId, agentId: "abot", missionId: "accepted-mission",
    role: "user", purpose: "request", source: null, text: f.input.text, createdAt: f.input.startAt }] });
  const [projection] = await f.service.list("abot"); expect(projection?.occurrences[0]).toEqual(occurrence);
  expect(projection?.revision).toBe(f.legacy.schedules[0].revision);
  const restored = f.another(); await restored.start();
  expect(f.send).not.toHaveBeenCalled();
  expect((await restored.list("abot"))[0]).toMatchObject({ status: "completed", binding: f.legacy.schedules[0].binding,
    occurrences: [{ messageId: occurrence.messageId, status: "accepted", missionId: "accepted-mission", binding: occurrence.binding }] });
});

test("editing an older schedule without budget controls preserves the legacy cap after restart", async () => {
  const f = await agentsScheduleFixture(60_000, 2); fixtures.push(f);
  const created = await f.service.create(f.input);
  const previous = JSON.parse(await readFile(f.filename, "utf8"));
  previous.schemaVersion = 2;
  const bytes = JSON.stringify(previous);
  await writeFile(f.filename, bytes);
  const restarted = f.another();
  expect(await restarted.list()).toEqual([created]);
  expect(await readFile(f.filename, "utf8")).toBe(bytes);
  const { id, agentId, limits, ...edit } = f.input;
  const updated = await restarted.update(id, created.revision, { ...edit, title: "Updated" }, agentId);
  expect(updated.limits).toEqual(limits);
  await restarted.update(id, updated.revision, { ...edit, title: "Updated again", limits: null }, agentId);
  const saved = JSON.parse(await readFile(f.filename, "utf8"));
  expect(saved).toMatchObject({ schemaVersion: 3, schedules: [{ id, agentId, limits, maxOccurrences: 2 }] });
  f.advance(1000); await restarted.tick();
  expect(f.send).toHaveBeenCalledExactlyOnceWith(agentId, expect.objectContaining({ limits }));
});

test.each([1, 2, 3])("a missing cap in a v%i journal fails closed", async (schemaVersion) => {
  const f = await agentsScheduleFixture(); fixtures.push(f);
  await f.service.create(f.input);
  const saved = JSON.parse(await readFile(f.filename, "utf8"));
  saved.schemaVersion = schemaVersion;
  delete saved.schedules[0].limits;
  await writeFile(f.filename, JSON.stringify(saved));
  f.advance(1000); await expect(f.service.tick()).rejects.toThrow("agents_schedule_invalid");
  if (schemaVersion < 3) {
    saved.schedules[0].limits = null;
    await writeFile(f.filename, JSON.stringify(saved));
    await expect(f.service.tick()).rejects.toThrow("agents_schedule_invalid");
  }
  expect(f.send).not.toHaveBeenCalled();
});
